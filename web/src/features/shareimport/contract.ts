/** 分享导入的固定文案与链接解析；只认 DeepSeek 的公开分享页 */

export type ShareError = 'bad-link' | 'not-found' | 'network' | 'empty' | 'too-long'

export const SHARE_ERROR_TEXT: Record<ShareError, string> = {
  'bad-link': '这不是 DeepSeek 的分享链接（应形如 https://chat.deepseek.com/share/…）',
  'not-found': '分享不存在或已失效',
  network: '网络请求失败，请检查网络后重试',
  empty: '这个分享里没有可导入的文字内容',
  'too-long': '这个分享太长（超过 2000 条消息），暂不支持导入',
}

/** 一次最多导入的消息条数：防一条异常分享把本地库塞爆 */
export const SHARE_MESSAGE_LIMIT = 2000

const SHARE_ORIGIN = 'https://chat.deepseek.com'
const SHARE_ID = /^[A-Za-z0-9_-]{4,64}$/

/** 接受分享链接或裸 id；链接必须是 chat.deepseek.com 下的 /share/<id> */
export const parseShareLink = (input: string): { ok: true; shareId: string } | { ok: false } => {
  const text = input.trim()
  if (!text) {
    return { ok: false }
  }
  if (SHARE_ID.test(text)) {
    return { ok: true, shareId: text }
  }
  try {
    const url = new URL(text, SHARE_ORIGIN)
    if (url.hostname !== 'chat.deepseek.com') {
      return { ok: false }
    }
    const match = /\/share\/([A-Za-z0-9_-]{4,64})/.exec(url.pathname)
    return match ? { ok: true, shareId: match[1] } : { ok: false }
  } catch {
    return { ok: false }
  }
}

/** 公开读接口：无需 Key / Cookie，返回分享会话的 JSON（实测 2026-11-26） */
export const shareContentUrl = (shareId: string): string =>
  `${SHARE_ORIGIN}/api/v0/share/content?share_id=${encodeURIComponent(shareId)}`
