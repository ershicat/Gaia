/**
 * 后台输出的原生缓存通道。
 *
 * 为什么需要它：页面切到后台后，WebView 会把正在进行的响应体读取掐掉——实测切走后几秒就没有新块，
 * 回到前台直接 network error（详见 docs / 功能库 §7 的实测记录）。所以流交给原生进程收：
 * `/__gaia/stream/open` 起流并由原生缓冲，页面用 `/__gaia/stream/read?offset=` 按偏移取字节。
 * 切走/黑屏期间页面取不到东西没关系，原生一直在收；回来接着读，回复就是完整的。
 *
 * 没有原生端点（浏览器直开）时 ping 失败，调用方回落到直连 fetch，行为与以前一致。
 */
import { diagRecord } from '../../platform/index.js'

const PING = '/__gaia/stream/ping'
const OPEN = '/__gaia/stream/open'
const READ = '/__gaia/stream/read'
const CLOSE = '/__gaia/stream/close'
/** 原生端点用这个头收目标地址（与 /__gaia/proxy 同一套约定） */
const TARGET_HEADER = 'X-Gaia-Target'

/** 原生通道上的事件记进诊断日志：后台出问题时这是唯一能回看时间线的入口 */
const trace = (message: string): void => {
  diagRecord('info', 'stream', message)
}

/** 单次取字节的等待上限：后台时请求可能被系统挂起，超时就重试；缓冲在原生那边不会丢 */
const POLL_TIMEOUT_MS = 6000
/** 前台轮询间隔：越小越像逐字到达 */
const POLL_FAST_MS = 80
/** 后台轮询间隔：省电，也不跟系统的挂起对着干 */
const POLL_SLOW_MS = 1500
/** 前台连续失败这么多次就放弃；后台不设上限（缓冲在原生那边，回来还能接着读） */
const POLL_MAX_FAILURES = 40

export type NativeOpen =
  | { kind: 'unavailable' }
  | { kind: 'opened'; id: string }
  /** 服务端自己回了非 SSE 或错误码；body 是上游原文（与原 fetch 路径的报错口径一致） */
  | { kind: 'rejected'; status: number; contentType: string; body: string }

let available: boolean | null = null
/** 原生通道一旦出错就本页停用，回落到直连（避免把聊天彻底卡死） */
let disabled = false

/** 页面上还开着的流：页面卸载时一并收掉，别在原生侧留孤儿缓冲 */
const activeStreams = new Set<string>()

export const nativeStreamAvailable = async (): Promise<boolean> => {
  if (disabled) {
    return false
  }
  if (available !== null) {
    return available
  }
  try {
    const response = await fetch(PING, { cache: 'no-store' })
    available = response.ok && (await response.text()).includes('gaia-stream')
  } catch {
    available = false
  }
  return available
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 起一条流：请求体原样交给原生，响应头先拿到（状态码不对立刻能回给页面） */
export const openNativeStream = async (
  url: string,
  headers: Record<string, string>,
  payload: string,
  signal: AbortSignal
): Promise<NativeOpen> => {
  if (!(await nativeStreamAvailable())) {
    return { kind: 'unavailable' }
  }
  const requestHeaders = new Headers(headers)
  requestHeaders.set(TARGET_HEADER, url)
  let response: Response
  try {
    response = await fetch(OPEN, {
      method: 'POST',
      headers: requestHeaders,
      body: payload,
      signal,
      cache: 'no-store',
    })
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    disabled = true
    return { kind: 'unavailable' }
  }
  if (!response.ok) {
    disabled = true
    return { kind: 'unavailable' }
  }
  let opened: unknown
  try {
    opened = await response.json()
  } catch {
    disabled = true
    return { kind: 'unavailable' }
  }
  if (!isRecord(opened)) {
    disabled = true
    return { kind: 'unavailable' }
  }
  const status = typeof opened.status === 'number' ? opened.status : 0
  const contentType = typeof opened.type === 'string' ? opened.type : ''
  const body = typeof opened.body === 'string' ? opened.body : ''
  const id = typeof opened.id === 'string' && opened.id ? opened.id : null
  if (!id) {
    trace(`原生流未建立 status=${status} type=${contentType}`)
    return { kind: 'rejected', status, contentType, body }
  }
  activeStreams.add(id)
  trace(`原生流 ${id} 已开 status=${status} type=${contentType}`)
  return { kind: 'opened', id }
}

export const closeNativeStream = async (id: string): Promise<void> => {
  activeStreams.delete(id)
  try {
    await fetch(`${CLOSE}?id=${encodeURIComponent(id)}`, { cache: 'no-store' })
  } catch {
    // 原生端点已经关了（或页面正在卸载）：尽力而为
  }
}

const abortError = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException('aborted', 'AbortError')

/** 等一会儿；被中止时立刻返回，交给调用方抛错 */
const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve()
      return
    }
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

type PollResult = { bytes: Uint8Array; state: string; error: string }

/** 取一次字节；超时与中止分开处理：超时算失败重试，中止直接抛 */
const pollOnce = async (id: string, offset: number, signal: AbortSignal): Promise<PollResult> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS)
  const onAbort = () => controller.abort()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(
      `${READ}?id=${encodeURIComponent(id)}&offset=${offset}`,
      { cache: 'no-store', signal: controller.signal }
    )
    if (response.status === 404) {
      return { bytes: new Uint8Array(0), state: 'missing', error: '' }
    }
    if (!response.ok) {
      throw new Error(`native stream read failed: ${response.status}`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    const state = response.headers.get('X-Gaia-Stream-State') ?? 'running'
    const rawError = response.headers.get('X-Gaia-Stream-Error') ?? ''
    let error = ''
    try {
      error = rawError ? decodeURIComponent(rawError.replace(/\+/g, ' ')) : ''
    } catch {
      error = rawError
    }
    return { bytes, state, error }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * 把原生缓冲读成字节流：按偏移递增地取，取完即结束。
 * onError 由调用方给（services/api 的 ApiError 在那边，避免循环依赖）。
 */
export const nativeStreamBody = (
  id: string,
  signal: AbortSignal,
  onError: (message: string) => Error
): ReadableStream<Uint8Array> => {
  let offset = 0
  let finished = false
  const finish = () => {
    if (finished) {
      return
    }
    finished = true
    void closeNativeStream(id)
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let failures = 0
      const hiddenNow = (): boolean =>
        typeof document !== 'undefined' && document.visibilityState === 'hidden'
      try {
        for (;;) {
          if (signal.aborted) {
            controller.error(abortError(signal))
            return
          }
          let poll: PollResult
          try {
            poll = await pollOnce(id, offset, signal)
          } catch (error) {
            if (signal.aborted) {
              controller.error(error)
              return
            }
            failures += 1
            if (failures === 1 || failures % 10 === 0) {
              trace(
                `原生流 ${id} 取字节失败第 ${failures} 次（已收 ${offset} 字节）：${
                  error instanceof Error ? error.message : String(error)
                }`
              )
            }
            // 页面在后台时请求可能被系统挂起：不设上限地退避重试，回来接着读；
            // 前台连续失败才判定为真出错
            if (failures > POLL_MAX_FAILURES && !hiddenNow()) {
              controller.error(onError('读取原生缓冲失败：网络或本机服务无响应'))
              return
            }
            await wait(failures < 5 ? 300 : hiddenNow() ? 3000 : 1500, signal)
            continue
          }
          failures = 0
          if (poll.bytes.length > 0) {
            offset += poll.bytes.length
            controller.enqueue(poll.bytes)
          }
          if (poll.state === 'done') {
            trace(`原生流 ${id} 收完 ${offset} 字节`)
            controller.close()
            return
          }
          if (poll.state === 'error') {
            if (poll.bytes.length > 0) {
              // controller.error() 会清掉还没被读走的队列，先让消费方把这批读完，
              // 否则服务端最后那句错误正文（往往就在这批字节里）会被丢掉
              await wait(0, signal)
            }
            trace(`原生流 ${id} 上游出错（已收 ${offset} 字节）：${poll.error}`)
            controller.error(onError(poll.error || '流在生成中途中断'))
            return
          }
          if (poll.state === 'missing') {
            trace(`原生流 ${id} 失效（已收 ${offset} 字节）`)
            controller.error(onError('原生缓冲已失效（应用可能被系统回收）'))
            return
          }
          const hidden = hiddenNow()
          await wait(hidden ? POLL_SLOW_MS : poll.bytes.length > 0 ? 0 : POLL_FAST_MS, signal)
        }
      } finally {
        finish()
      }
    },
    cancel() {
      finish()
    },
  })
}

/** 页面卸载：把所有还开着的流收掉 */
export const closeAllNativeStreams = (): void => {
  for (const id of activeStreams) {
    void closeNativeStream(id)
  }
  activeStreams.clear()
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', closeAllNativeStreams)
}
