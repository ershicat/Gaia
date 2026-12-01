/**
 * 附件在请求里的落地方式（L1 services 层，不认"服务商"概念，只看 platform 给的能力位）。
 *
 * 三条路：
 * - files-api（DeepSeek）：附件早已 POST 上传拿到 file_id，请求里只写 id；
 * - inline（OpenAI 兼容）：图片塞 image_url 的 data: base64，其余按纯文本读出来拼进正文；
 * - inline（Anthropic 原生）：图片与 PDF 都用 base64 source 块，其余按纯文本。
 *
 * 为什么 base64 只在发送这一瞬间读：原件存在 IndexedDB，读出来是 Blob；
 * 转 base64 会占内存（图片实测 2–4 倍），所以按需读、不缓存、不落盘。
 */
import { currentAttachmentCapability } from '../../platform/index.js'
import { loadFile } from '../chat/db.js'

/** 内联的纯文本类扩展名：这些可以当文字塞进正文，不需要解析 */
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'log',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'h', 'cpp', 'hpp',
  'cs', 'go', 'rs', 'rb', 'php', 'swift', 'kt', 'sh', 'bat', 'ps1', 'sql', 'html', 'css',
])

/** Blob → base64（不含 data: 前缀） */
const toBase64 = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

/** 内联能装的单文件上限：base64 会让体积涨 4/3，再大就别占满内存了 */
const INLINE_MAX_BYTES = 12 * 1024 * 1024
/** 纯文本内联进正文时的截断长度 */
const INLINE_TEXT_LIMIT = 200_000

export type InlineAttachment = {
  name: string
  mimeType: string
  isImage: boolean
  /** 图片/PDF：data:...;base64,... 可直接塞给服务商 */
  dataUrl?: string
  /** 纯文本类：读出来的正文（已截断） */
  text?: string
  /** 读不到原件或超限时的说明，写进正文占位 */
  unavailable?: string
}

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * 把本地原件读成内联形态。
 * 读不到原件（导入的文档只有元数据）或超限时不抛错，返回带 unavailable 的项——
 * 一个附件读不出来不该让整轮发送失败，正文里留一句占位即可。
 *
 * loadBlob 允许调用方先给内存里的原件：刚发出去那一轮的原件还在 pendingFiles 队列里、
 * 尚未落库，直接走 IndexedDB 会读到 undefined。
 */
export const readInlineAttachment = async (
  id: string,
  name: string,
  mimeType: string,
  isImage: boolean,
  loadBlob?: (id: string) => Promise<Blob | undefined>
): Promise<InlineAttachment> => {
  const ext = extOf(name)
  const capability = currentAttachmentCapability()
  const wantsBinary = isImage || (ext === 'pdf' && capability.pdf)

  let blob: Blob | undefined
  try {
    blob = loadBlob ? await loadBlob(id) : await loadFile(id)
  } catch {
    blob = undefined
  }
  if (!blob) {
    return { name, mimeType, isImage, unavailable: '本地没有这个文件的原件，未能随本轮发出' }
  }
  if (blob.size > INLINE_MAX_BYTES) {
    return {
      name,
      mimeType,
      isImage,
      unavailable: `文件超过内联上限（${Math.round(INLINE_MAX_BYTES / 1048576)} MB），未能随本轮发出`,
    }
  }

  if (wantsBinary) {
    const base64 = await toBase64(blob)
    const type = mimeType || (isImage ? 'image/png' : 'application/pdf')
    return { name, mimeType: type, isImage, dataUrl: `data:${type};base64,${base64}` }
  }

  // 其余一律当文本读；二进制（Office、zip 等）读出来是乱码，明确说明而不是硬塞
  if (!TEXT_EXTS.has(ext)) {
    return {
      name,
      mimeType,
      isImage: false,
      unavailable: '当前服务商不能解析这种格式，请切回 DeepSeek 官方再发',
    }
  }
  const raw = await blob.text()
  const clipped =
    raw.length > INLINE_TEXT_LIMIT ? `${raw.slice(0, INLINE_TEXT_LIMIT)}\n…（已截断）` : raw
  return { name, mimeType: mimeType || 'text/plain', isImage: false, text: clipped }
}

/** 内联附件 → 拼进正文的文字段（图片与 PDF 走内容块，不在这里） */
export const inlineNote = (item: InlineAttachment): string => {
  if (item.text !== undefined) {
    return `【附件：${item.name}】\n${item.text}`
  }
  return `【附件：${item.name}】${item.unavailable ?? '已随本轮发出'}`
}
