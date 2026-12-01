import { normalizeSession } from '../../services/chat/branches.js'
import type {
  AssistantMessage,
  Message,
  ReplyBlock,
  Session,
  UserMessage,
} from '../../services/chat/types.js'
import { createId } from '../../utils/id.js'
import { SHARE_MESSAGE_LIMIT, type ShareError } from './contract.js'
import type { SharedData, SharedMessage } from './fetchShare.js'

export type ShareParseResult = { ok: true; session: Session } | { ok: false; error: ShareError }

/** 标题取第一条用户提问的前 20 字（分享接口给的标题恒为 Shared Conversation，没法用） */
const TITLE_LENGTH = 20

const ATTACHMENT_PLACEHOLDER = (count: number): string =>
  `（这条消息带 ${count} 个附件，未随分享导入）`

const joinFragments = (message: SharedMessage, type: string): string =>
  (message.fragments ?? [])
    .filter((fragment) => fragment.type === type)
    .map((fragment) => fragment.content ?? '')
    .join('')
    .trim()

const attachmentCount = (message: SharedMessage): number =>
  (message.fragments ?? [])
    .filter((fragment) => fragment.type === 'FILE')
    .reduce((total, fragment) => total + (fragment.files?.length ?? 0), 0)

/** inserted_at 是秒（浮点）；缺失时按顺序用当前时间递补，保证时间单调 */
const stampOf = (message: SharedMessage, fallback: number): number =>
  typeof message.inserted_at === 'number' && Number.isFinite(message.inserted_at)
    ? Math.round(message.inserted_at * 1000)
    : fallback

const toUser = (message: SharedMessage, stamp: number): UserMessage | null => {
  const body = joinFragments(message, 'REQUEST')
  const attachments = attachmentCount(message)
  const content = [body, attachments > 0 ? ATTACHMENT_PLACEHOLDER(attachments) : '']
    .filter(Boolean)
    .join('\n\n')
  if (!content) {
    return null
  }
  return { id: createId(), role: 'user', content, files: [], createdAt: stamp }
}

const toAssistant = (message: SharedMessage, stamp: number): AssistantMessage | null => {
  const blocks: ReplyBlock[] = []
  const thinking = joinFragments(message, 'THINK')
  const answer = joinFragments(message, 'RESPONSE')
  if (thinking) {
    blocks.push({ type: 'thinking', thinking })
  }
  if (answer) {
    blocks.push({ type: 'text', text: answer })
  }
  if (blocks.length === 0) {
    return null
  }
  return {
    id: createId(),
    role: 'assistant',
    createdAt: stamp,
    model: null,
    prefix: false,
    status: 'done',
    blocks,
  }
}

/**
 * 分享 JSON → 本地会话。只转换文字与思考：
 * 图片/文件的签名路径匿名取回来是 HTML 落地页（实测），拿不到原件，所以只留一行占位。
 * 导入的会话不绑角色（noPersona），下一句话不会被套上当前角色的人设。
 */
export const shareToSession = (data: SharedData, now = Date.now()): ShareParseResult => {
  const source = data.messages ?? []
  if (source.length > SHARE_MESSAGE_LIMIT) {
    return { ok: false, error: 'too-long' }
  }
  const messages: Message[] = []
  /** 标题素材：第一条用户提问的原文（不含附件占位），分享接口自带的标题恒为 Shared Conversation */
  let firstQuestion = ''
  for (const [index, item] of source.entries()) {
    const stamp = stampOf(item, now + index)
    if (item.role === 'USER') {
      const user = toUser(item, stamp)
      if (user) {
        if (!firstQuestion) {
          firstQuestion = joinFragments(item, 'REQUEST')
        }
        messages.push(user)
      }
      continue
    }
    if (item.role === 'ASSISTANT') {
      const assistant = toAssistant(item, stamp)
      if (assistant) {
        messages.push(assistant)
      }
    }
  }
  // 一问一答都不全的分享没有导入价值：宁可报错，也不留一个空会话
  if (
    !messages.some((message) => message.role === 'user') ||
    !messages.some((message) => message.role === 'assistant')
  ) {
    return { ok: false, error: 'empty' }
  }
  const title =
    firstQuestion.replace(/\s+/g, ' ').trim().slice(0, TITLE_LENGTH) || '导入的分享对话'
  const createdAt = messages[0]?.createdAt ?? now
  return {
    ok: true,
    session: normalizeSession({
      id: createId(),
      title,
      createdAt,
      updatedAt: messages.at(-1)?.createdAt ?? now,
      kind: 'single',
      // 导入的历史会话不注入角色人格（与「上传历史文件」一致）
      noPersona: true,
      messages,
    }),
  }
}
