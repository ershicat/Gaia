import { shareContentUrl, type ShareError } from './contract.js'

/** 分享接口里真正用到的字段；其余字段一律不读，接口加字段不会影响这里 */
export type SharedFragment = {
  type?: string
  content?: string
  files?: { file_name?: string; is_image?: boolean }[]
}

export type SharedMessage = {
  role?: string
  inserted_at?: number
  fragments?: SharedFragment[]
}

export type SharedData = {
  title?: string
  messages?: SharedMessage[]
}

type Envelope = {
  code?: number
  data?: {
    biz_code?: number
    biz_msg?: string
    biz_data?: SharedData | null
  } | null
}

export type ShareFetchResult = { ok: true; data: SharedData } | { ok: false; error: ShareError }

/** 原生同源转发端点（LocalServer 里现成的）：分享接口不回 CORS 头，页面直连必被拦 */
const PROXY_PATH = '/__gaia/proxy'
const PROXY_PING_PATH = '/__gaia/proxy/ping'
const PROXY_TARGET_HEADER = 'X-Gaia-Target'
const REQUEST_TIMEOUT_MS = 20_000

let proxyReady: boolean | null = null

const hasProxy = async (): Promise<boolean> => {
  if (proxyReady !== null) {
    return proxyReady
  }
  try {
    const response = await fetch(PROXY_PING_PATH, { cache: 'no-store' })
    proxyReady = response.ok && (await response.text()).includes('gaia-proxy')
  } catch {
    proxyReady = false
  }
  return proxyReady
}

/**
 * 拉取一条分享。App 内走原生转发（服务端对服务端，没有 Origin 也没有 CORS）；
 * 没有原生环境时退回直连（浏览器里多半会被 CORS 拦，如实报网络失败，不抛异常）。
 */
export const fetchShare = async (shareId: string): Promise<ShareFetchResult> => {
  const target = shareContentUrl(shareId)
  const headers: Record<string, string> = { Accept: 'application/json' }
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = (await hasProxy())
      ? await fetch(PROXY_PATH, {
          method: 'GET',
          cache: 'no-store',
          headers: { ...headers, [PROXY_TARGET_HEADER]: target },
          signal: controller.signal,
        })
      : await fetch(target, { method: 'GET', cache: 'no-store', headers, signal: controller.signal })
    if (!response.ok) {
      return { ok: false, error: 'network' }
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      // 接口改版时可能回 HTML 落地页：当作网络层失败，不产生半截会话
      return { ok: false, error: 'network' }
    }
    const data = (payload as Envelope | null)?.data
    // 不存在的分享 HTTP 仍是 200，必须看 biz_code（实测：biz_code 1 / share does not exist）
    if (!data || data.biz_code !== 0 || !data.biz_data) {
      return { ok: false, error: 'not-found' }
    }
    return { ok: true, data: data.biz_data }
  } catch {
    return { ok: false, error: 'network' }
  } finally {
    window.clearTimeout(timer)
  }
}
