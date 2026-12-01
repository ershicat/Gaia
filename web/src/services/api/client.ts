import { translate, type TranslationMessage } from '../../i18n/index.js'
import { apiOrigin, currentApiTarget, type ApiTarget } from '../../platform/index.js'
import { nativeStreamBody, openNativeStream } from './nativeStream.js'
import { openAiUrl, parseOpenAiStream, toOpenAiBody } from './openai.js'
import { readMessageEvent } from './parseEvent.js'
import { readServerSentEvents } from './sse.js'
import type {
  ApiErrorBody,
  CreateMessageRequest,
  FileBlockParam,
  FileObject,
  FilePurpose,
  MessageParam,
  MessageStreamEvent,
  TextBlockParam,
} from './types.js'

/** 构建期默认接口地址（https://api.deepseek.com）；运行期由宿主下发的地址覆盖 */
const DEFAULT_ORIGIN = __API_ORIGIN__
/** 引用 Files API 上传的图片、调用 Anthropic 兼容 Files API 时必须携带 */
const FILES_BETA = 'files-api-2025-04-14'
/** 第三方 Anthropic 原生接口要求的版本头 */
const ANTHROPIC_VERSION = '2023-06-01'
/** 第三方 Anthropic 原生接口必填 max_tokens；DeepSeek 侧不传，走服务端默认 */
const FOREIGN_ANTHROPIC_MAX_TOKENS = 8192

/** 当前接口地址：宿主下发优先，否则用构建期默认值 */
export const apiBase = (): string => apiOrigin(DEFAULT_ORIGIN)
/** Anthropic 兼容接口的前缀（DeepSeek 专有布局） */
const anthropicBase = (): string => `${apiBase()}/anthropic/v1`

/** 当前接口目标；null 表示按构建期默认的 DeepSeek 走 */
const target = (): ApiTarget | null => currentApiTarget()

const baseOf = (api: ApiTarget | null): string => api?.baseUrl ?? apiBase()

/** 模型列表地址：服务商预设优先，否则用 DeepSeek 的 /models */
const modelsUrl = (api: ApiTarget | null): string => `${baseOf(api)}${api?.modelsPath ?? '/models'}`

export type ApiErrorKind =
  /** 非 2xx 响应 */
  | 'http'
  /** 流中返回的错误帧（如等待生成超时），随后连接关闭 */
  | 'stream'
  /** 请求没有到达服务端（断网、跨域被拦截等） */
  | 'network'
  /** 流在 message_stop 之前结束 */
  | 'interrupted'
  /** 响应不符合协议（如非 SSE 响应） */
  | 'protocol'

export class ApiError extends Error {
  readonly localMessage?: TranslationMessage

  constructor(
    readonly kind: ApiErrorKind,
    message: string | TranslationMessage,
    readonly status?: number
  ) {
    super(typeof message === 'string' ? message : translate(message.key, message.params))
    this.name = 'ApiError'
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

const readErrorResponse = async (
  response: Response,
  kind: 'http' | 'protocol' = 'http',
  fallback = response.statusText
): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  let message = text || fallback
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      message = body.error.message
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return new ApiError(kind, message, response.status)
}

/**
 * 本机转发端点（安卓壳的 LocalServer 提供）。有些第三方中转站拒绝浏览器发起的请求
 * （看到 Origin 就 403，或不回 CORS 头），页面里的 fetch 直接报 "Failed to fetch"。
 * 这个端点由原生发起上游请求，与服务端对服务端等价，因此不受 CORS 与 Origin 限制。
 */
const PROXY_PATH = '/__gaia/proxy'
const PROXY_PING_PATH = `${PROXY_PATH}/ping`
const PROXY_TARGET_HEADER = 'X-Gaia-Target'

/** 本机转发是否可用：只探一次。纯浏览器里没有这个端点，探测失败就永久关掉 */
let proxyAvailable: boolean | null = null

const hasNativeProxy = async (): Promise<boolean> => {
  if (proxyAvailable !== null) {
    return proxyAvailable
  }
  try {
    const response = await fetch(PROXY_PING_PATH, { cache: 'no-store' })
    proxyAvailable = response.ok && (await response.text()).includes('gaia-proxy')
  } catch {
    proxyAvailable = false
  }
  return proxyAvailable
}

/** 同源，因此没有预检也没有 Origin 限制；目标地址走 X-Gaia-Target 头 */
const fetchThroughProxy = (url: string, init: RequestInit): Promise<Response> => {
  const headers = new Headers(init.headers)
  headers.set(PROXY_TARGET_HEADER, url)
  return fetch(PROXY_PATH, { ...init, headers })
}

export const request = async (url: string, init: RequestInit): Promise<Response> => {
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }
    // 直连失败：可能只是中转站拒绝网页端，改由本机转发重试一次。
    // 只有真正的连接失败才走到这里；服务端返回的错误码在上面的 try 之外处理，不会重试。
    let retried: Response | null = null
    if (await hasNativeProxy()) {
      try {
        retried = await fetchThroughProxy(url, init)
      } catch {
        retried = null
      }
    }
    if (retried === null) {
      throw new ApiError('network', error instanceof Error ? error.message : String(error))
    }
    response = retried
  }
  if (!response.ok) {
    throw await readErrorResponse(response)
  }
  return response
}

const anthropicHeaders = (apiKey: string, beta: boolean): Record<string, string> => ({
  // DeepSeek 兼容接口的鉴权方式，也可使用 Authorization: Bearer。
  'x-api-key': apiKey,
  // Files API 和通过 file_id 引用图片时必传；纯文本聊天无需携带。
  ...(beta ? { 'anthropic-beta': FILES_BETA } : {}),
})

/** 校验与拉模型用的鉴权头：第三方 Anthropic 原生要 x-api-key + 版本头，其余用 Bearer */
const modelHeaders = (api: ApiTarget | null, apiKey: string): Record<string, string> =>
  api?.protocol === 'anthropic' && !api.serverTools
    ? { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION }
    : { Authorization: `Bearer ${apiKey}` }

/** 用 GET /models 校验 API Key（不产生费用） */
export const verifyApiKey = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  const api = target()
  await request(modelsUrl(api), {
    method: 'GET',
    headers: modelHeaders(api, apiKey),
    signal,
  })
}

/** 拉服务商模型列表；返回 id 数组，失败抛 ApiError 由调用方提示 */
export const listModels = async (apiKey: string, signal?: AbortSignal): Promise<string[]> => {
  const api = target()
  const response = await request(modelsUrl(api), {
    method: 'GET',
    headers: modelHeaders(api, apiKey),
    cache: 'no-store',
    signal,
  })
  const body: unknown = await response.json().catch(() => null)
  const list =
    body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: unknown[] }).data as unknown[])
      : []
  return list
    .map((item) =>
      item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
        ? ((item as { id: string }).id)
        : ''
    )
    .filter((id) => id !== '')
}

/**
 * POST /anthropic/v1/files 上传附件（不设过期时间，会话里的历史附件一直可用）。
 * purpose 为 null 时不传该字段（图片）；purpose 必须排在 file 之前。
 */
export const uploadFile = async (
  apiKey: string,
  file: File,
  purpose: FilePurpose | null,
  signal?: AbortSignal
): Promise<FileObject> => {
  const form = new FormData()
  if (purpose) {
    form.append('purpose', purpose)
  }
  form.append('file', file)
  const response = await request(`${anthropicBase()}/files`, {
    method: 'POST',
    headers: anthropicHeaders(apiKey, true),
    body: form,
    signal,
  })
  return (await response.json()) as FileObject
}

/** DELETE /anthropic/v1/files/{file_id} */
export const deleteFile = async (apiKey: string, fileId: string): Promise<void> => {
  await request(`${anthropicBase()}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: anthropicHeaders(apiKey, true),
  })
}

const hasFile = (body: CreateMessageRequest) =>
  body.messages.some(
    (message) =>
      typeof message.content !== 'string' &&
      message.content.some((block) => block.type === 'image' || block.type === 'document')
  )

/** 逐个消费 SSE 事件并产出可识别的流事件，收到 message_stop 时结束 */
async function* streamAnthropicEvents(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  for await (const { event: eventName, data } of readServerSentEvents(stream, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName !== 'error') {
        continue
      }
    }
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    const event = readMessageEvent(payload)
    if (!event) {
      continue
    }
    yield event
    if (event.type === 'message_stop') {
      return
    }
  }
  // 服务端没有提供错误内容时保持为空，不推测断流原因。
  throw new ApiError('interrupted', '')
}

/**
 * 服务端错误体里取一句人话：与 readErrorResponse 同一口径（先看 error.message，再看原文）。
 */
const errorTextOf = (text: string): string => {
  const raw = text.trim()
  if (!raw) {
    return ''
  }
  try {
    const body: unknown = JSON.parse(raw)
    if (isErrorBody(body)) {
      return body.error.message
    }
  } catch {
    // 非 JSON 错误体直接用原文
  }
  return raw
}

/**
 * 打开一次聊天请求的响应字节流。
 *
 * 有原生端点（安卓壳）时走原生缓存流：请求由原生发出并缓冲，页面按偏移取字节，
 * 所以切后台/黑屏时流不会断（页面切走期间 WebView 会掐掉自己那条流，见 nativeStream.ts）。
 * 浏览器直开或原生通道不可用时回落到原来的直连 fetch。
 */
const openChatStream = async (
  url: string,
  headers: Record<string, string>,
  payload: string,
  signal: AbortSignal
): Promise<ReadableStream<Uint8Array>> => {
  const native = await openNativeStream(url, headers, payload, signal)
  if (native.kind === 'opened') {
    return nativeStreamBody(native.id, signal, (message) => new ApiError('stream', message))
  }
  if (native.kind === 'rejected') {
    const message = errorTextOf(native.body)
    if (native.status >= 200 && native.status < 300) {
      throw new ApiError('protocol', message)
    }
    throw new ApiError('http', message || `HTTP ${native.status}`, native.status)
  }
  const response = await request(url, { method: 'POST', headers, body: payload, signal })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  return response.body
}

/**
 * POST {chatPath}（stream: true）：
 * - 未选服务商 / DeepSeek：原样发 Anthropic 兼容请求体（含服务端工具）；
 * - 其它 Anthropic 原生服务商：消息转纯文本、去掉 DeepSeek 专属字段、补 max_tokens 与版本头；
 * - OpenAI 兼容服务商：走 openai.ts 的转换与解析。
 * 中止请求时抛出 signal 的 AbortError。
 */
export async function* streamMessage(
  apiKey: string,
  body: CreateMessageRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const api = target()

  if (api?.protocol === 'openai') {
    yield* streamOpenAi(api, apiKey, body, signal)
    return
  }

  const url = api ? `${api.baseUrl}${api.chatPath}` : `${anthropicBase()}/messages`

  if (!api || api.serverTools) {
    const stream = await openChatStream(
      url,
      {
        ...anthropicHeaders(apiKey, hasFile(body)),
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      JSON.stringify({ ...body, stream: true }),
      signal
    )
    yield* streamAnthropicEvents(stream, signal)
    return
  }

  // 第三方 Anthropic 原生：自身就是 Anthropic 形，内容块（含 base64 图片/PDF）原样保留
  const messages = toForeignAnthropicMessages(body)
  const stream = await openChatStream(
    url,
    {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    JSON.stringify({
      model: body.model,
      system: body.system,
      messages,
      max_tokens: FOREIGN_ANTHROPIC_MAX_TOKENS,
      stream: true,
      ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    }),
    signal
  )
  yield* streamAnthropicEvents(stream, signal)
}

/**
 * 第三方 Anthropic 原生接口的消息体：
 * - latest_reminder 是 DeepSeek 扩展角色，别家不认，正文并进下一条 user；
 * - 服务端工具块、思考块不回传（别家没有这些）；
 * - 图片/PDF 的 base64 块原样保留，这是 Anthropic 原生就支持的形态。
 */
const toForeignAnthropicMessages = (body: CreateMessageRequest): MessageParam[] => {
  const messages: MessageParam[] = []
  let reminder = ''
  for (const message of body.messages) {
    if (message.role === 'latest_reminder') {
      reminder = message.content
      continue
    }
    if (message.role === 'assistant') {
      const blocks = message.content.filter(
        (block): block is TextBlockParam => block.type === 'text' && block.text.trim() !== ''
      )
      if (blocks.length > 0) {
        messages.push({ role: 'assistant', content: blocks })
      }
      continue
    }
    // user：文字与文件块都保留；提醒并进正文
    const fileBlocks =
      typeof message.content === 'string'
        ? []
        : message.content.filter((block): block is FileBlockParam => block.type !== 'text')
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .filter((block): block is TextBlockParam => block.type === 'text')
            .map((block) => block.text)
            .join('\n\n')
    const merged = reminder && text ? `${reminder}\n\n${text}` : reminder || text
    reminder = ''
    const content: (TextBlockParam | FileBlockParam)[] = [
      ...fileBlocks,
      ...(merged.trim() ? [{ type: 'text' as const, text: merged }] : []),
    ]
    if (content.length > 0) {
      messages.push({ role: 'user', content })
    }
  }
  return messages
}

/** OpenAI 兼容服务商：先按标准带 stream_options，个别服务商 400 时去掉它重试一次 */
async function* streamOpenAi(
  api: ApiTarget,
  apiKey: string,
  body: CreateMessageRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const url = openAiUrl(api)
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  }
  const send = (withUsage: boolean): Promise<ReadableStream<Uint8Array>> =>
    openChatStream(url, headers, JSON.stringify(toOpenAiBody(body, withUsage)), signal)

  let stream: ReadableStream<Uint8Array>
  try {
    stream = await send(true)
  } catch (error) {
    // 400 常见于不认 stream_options 的服务商；只在这种情况下降级重试一次
    if (error instanceof ApiError && error.status === 400) {
      stream = await send(false)
    } else {
      throw error
    }
  }

  try {
    yield* parseOpenAiStream(stream, body.model, signal)
  } catch (error) {
    if (error instanceof ApiError) {
      throw error
    }
    throw new ApiError('stream', error instanceof Error ? error.message : String(error))
  }
}
