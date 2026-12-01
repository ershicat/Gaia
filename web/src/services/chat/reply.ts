import type {
  AssistantBlockParam,
  FileBlockParam,
  MessageParam,
  MessageStreamEvent,
  MessageUsage,
  OutputBlockStart,
  TextBlockParam,
  UsagePatch,
} from '../api/types.js'
import type { InlineAttachment } from '../api/inline.js'
import { inlineNote } from '../api/inline.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  UserMessage,
} from './types.js'

/**
 * 文件块：两条通道共用同一处装配。
 * - files-api：按 file_id（附件的 serverId）引用，图片用 image、其余用 document；
 * - inline：用已读好的 base64，图片与 PDF 走内容块，其余在调用方拼成文字。
 * inline 里读不到原件的项不进内容块，改由 inlineNotes 在正文里留一句说明。
 */
const toFileBlocks = (
  files: FileAttachment[],
  inline?: ReadonlyMap<string, InlineAttachment>
): FileBlockParam[] => {
  const blocks: FileBlockParam[] = []
  for (const { id, serverId, isImage } of files) {
    if (inline) {
      const item = inline.get(id)
      if (!item?.dataUrl) {
        continue
      }
      const comma = item.dataUrl.indexOf(',')
      const colon = item.dataUrl.indexOf(':')
      const semi = item.dataUrl.indexOf(';')
      blocks.push({
        type: isImage ? 'image' : 'document',
        source: {
          type: 'base64',
          media_type: item.dataUrl.slice(colon + 1, semi),
          data: item.dataUrl.slice(comma + 1),
        },
      })
      continue
    }
    if (serverId) {
      blocks.push({
        type: isImage ? 'image' : 'document',
        source: { type: 'file', file_id: serverId },
      })
    }
  }
  return blocks
}

/** inline 通道里那些没进内容块的文件：正文里补一句，别让它们静默消失 */
const inlineNotes = (
  files: FileAttachment[],
  inline: ReadonlyMap<string, InlineAttachment> | undefined
): string[] => {
  if (!inline) {
    return []
  }
  return files.flatMap(({ id }) => {
    const item = inline.get(id)
    return item ? [inlineNote(item)] : []
  })
}

const toReplyBlock = (block: OutputBlockStart, now: number): ReplyBlock | null => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text, citations: block.citations ?? [] }
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        signature: block.signature,
        startedAt: now,
      }
    case 'server_tool_use':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
      return block
    default:
      return null
  }
}

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/**
 * 用量按字段合并：服务端可能只在 message_start 报输入侧、只在 message_delta 报最终输出
 * （真实 Anthropic 就是这样），两边缺的字段沿用上一份，别把已经拿到的命中数覆盖成 0。
 */
const mergeUsage = (base: MessageUsage | undefined, patch: UsagePatch | undefined): MessageUsage | undefined => {
  if (!patch) {
    return base
  }
  const merged: MessageUsage = {
    input_tokens: patch.input_tokens ?? base?.input_tokens ?? 0,
    cache_creation_input_tokens:
      patch.cache_creation_input_tokens ?? base?.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: patch.cache_read_input_tokens ?? base?.cache_read_input_tokens ?? 0,
    output_tokens: patch.output_tokens ?? base?.output_tokens ?? 0,
  }
  const serverToolUse = patch.server_tool_use ?? base?.server_tool_use
  return serverToolUse ? { ...merged, server_tool_use: serverToolUse } : merged
}

/**
 * 把一个流式事件合并进回复：只追加可识别的内容块，用本次请求的临时索引映射处理增量。
 * 跳过的块不占位；续写直接追加到已有内容之后，message_delta 更新结束原因与累计用量。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'message_start':
      return { ...next, usage: mergeUsage(next.usage, event.message.usage) }
    case 'content_block_start': {
      blockIndexes.delete(event.index)
      const block = toReplyBlock(event.content_block, now)
      if (!block) {
        // 客户端工具内容不保存；未完成的工具往返也不能作为续写前缀。
        return event.content_block.type === 'tool_use' ? { ...next, prefix: false } : next
      }
      blockIndexes.set(event.index, next.blocks.length)
      return { ...next, blocks: [...next.blocks, block] }
    }
    case 'content_block_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      const { delta } = event
      return updateBlock(next, index, (block) => {
        if (block.type === 'text' && delta.type === 'text_delta') {
          return { ...block, text: block.text + delta.text }
        }
        if (block.type === 'thinking' && delta.type === 'thinking_delta') {
          return { ...block, thinking: block.thinking + delta.thinking }
        }
        if (block.type === 'thinking' && delta.type === 'signature_delta') {
          return { ...block, signature: (block.signature ?? '') + delta.signature }
        }
        if (block.type === 'text' && delta.type === 'citations_delta') {
          return { ...block, citations: [...(block.citations ?? []), delta.citation] }
        }
        return block
      })
    }
    case 'content_block_stop': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) =>
        block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
          ? { ...block, endedAt: now }
          : block
      )
    }
    case 'message_delta':
      return {
        ...next,
        stopReason: event.delta.stop_reason,
        stopDetails: event.delta.stop_details,
        usage: mergeUsage(next.usage, event.usage),
      }
    default:
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文不能撤回，按协议要求由客户端丢弃，只保留工具块。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    return block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? [{ ...block, endedAt: now }]
      : [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/**
 * 只有正常达到输出上限或被停止的回复可续写，报错回复不能续写。
 * 末条限制由调用方判断，拒绝和客户端工具调用不能续写。
 * 本轮含服务端工具调用或结果（含 READ_LINK 和孤立结果块）的回复不能续写。
 * 服务端模板提示不能作为续写前缀。
 */
export const canContinueReply = (reply: AssistantMessage): boolean => {
  if (
    !reply.prefix ||
    reply.stopReason === 'refusal' ||
    reply.stopReason === 'tool_use' ||
    reply.blocks.some(
      (block) =>
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'web_fetch_tool_result' ||
        (block.type === 'text' && block.isTemplate)
    )
  ) {
    return false
  }
  return (
    reply.status === 'stopped' ||
    (reply.status === 'done' && reply.stopReason === 'max_tokens')
  )
}

/**
 * 已结束或停止且有回答文本的回复才放进上下文；被安全拒绝的轮次不回传。
 * 服务端模板提示不进入上下文。
 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((block) => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

/**
 * 有文件时用内容块数组：先文件后文本。
 * - 文件通道（files-api）按 Files API 的 file_id 引用；
 * - 内联通道用已读好的 base64，纯文本类与读不到原件的在正文里补说明。
 * note 是本轮附注（时间读数、召回片段），只拼进请求，不写回消息正文。
 */
const toUserParam = (
  { content, files }: UserMessage,
  note = '',
  inline?: ReadonlyMap<string, InlineAttachment>
): MessageParam => {
  const blocks = toFileBlocks(files, inline)
  const notes = inlineNotes(files, inline)
  const text = [note, ...notes, content].filter(Boolean).join('\n\n')
  return blocks.length === 0
    ? { role: 'user', content: text }
    : {
        role: 'user',
        content: [...blocks, ...(text ? [{ type: 'text' as const, text }] : [])],
      }
}

/**
 * assistant 的内容块按历史与续写场景转换：
 * - 历史思考及其签名不回传；开启思考时续写只保留本轮非空白思考及其签名；
 * - 文本块去掉 citations（服务端忽略）。相邻文本直接拼接，被思考或工具隔开的文本用空行连接；
 *   省略历史思考后仍保留其前后正文的空行；
 * - 工具调用和结果只保留 kind 为 read_link 的块，其他历史工具块不回传；
 * - 阅读链接结果原样回传，保留 signature：服务端解密后将页面拼回该轮提问末尾；
 */
const toAssistantParam = (
  { blocks }: AssistantMessage,
  prefix = false,
  thinking = false
): Extract<MessageParam, { role: 'assistant' }> => {
  const content: AssistantBlockParam[] = []
  // 成功阅读的网页靠签名恢复正文；缺少有效签名时，调用与结果都不回传。
  const unsignedReadLinks = new Set(
    blocks.flatMap((block) =>
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      block.content.type === 'web_fetch_result' &&
      !block.signature?.trim()
        ? [block.tool_use_id]
        : []
    )
  )
  /** 正在拼接的文本块；遇到任何非文本块（含不回传的思考块）就结束 */
  let text: TextBlockParam | null = null
  for (const block of blocks) {
    // 空思考不改变续写位置，也不应把两段正文隔开，导致后端额外插入空行。
    if (prefix && block.type === 'thinking' && !block.thinking.trim()) {
      continue
    }
    if (block.type === 'text') {
      if (text) {
        text.text += block.text
      } else {
        const previous = content.at(-1)
        text = {
          type: 'text',
          text: `${previous?.type === 'text' ? '\n\n' : ''}${block.text}`,
        }
        content.push(text)
      }
      continue
    }
    text = null
    if (prefix && thinking && block.type === 'thinking') {
      // 续写保留本轮思考，历史轮次的思考省略。
      const { type, thinking, signature } = block
      content.push({ type, thinking, signature: signature ?? '' })
    } else if (
      block.type === 'server_tool_use' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.id)
    ) {
      const { type, id, name, input, kind } = block
      content.push({ type, id, name, input, kind })
    } else if (
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.tool_use_id)
    ) {
      content.push(block)
    }
  }
  return {
    role: 'assistant',
    content: content.filter((block) => block.type !== 'text' || block.text !== ''),
  }
}

/** 历史中会进入请求上下文的轮次：提问后紧跟可用回答的才保留 */
export const getContextRounds = (history: Message[]): [UserMessage, AssistantMessage][] => {
  const rounds: [UserMessage, AssistantMessage][] = []
  for (let i = 0; i + 1 < history.length; i++) {
    const [user, reply] = [history[i], history[i + 1]]
    if (user.role === 'user' && isUsableReply(reply)) {
      rounds.push([user, reply])
      i++
    }
  }
  return rounds
}

/** 超出轮次上限时回落到上限的这个比例，留出滞回空间 */
const ROUND_KEEP_RATIO = 0.5

/**
 * 上下文轮次上限（滞回截断）。
 *
 * 与"每轮滑掉最老一条"的滑动窗口不同，只有轮数超过 limit 时截断点才前进一大步，
 * 之后的连续多轮不动，使请求前缀保持稳定、命中提示词缓存。
 * 保留轮数始终落在 [limit × 0.5, limit) 区间内。limit ≤ 0 表示不限制。
 */
export const limitRounds = <T>(rounds: T[], limit: number): T[] => {
  if (limit <= 0 || rounds.length <= limit) {
    return rounds
  }
  const target = Math.max(1, Math.round(limit * ROUND_KEEP_RATIO))
  const stride = Math.max(1, limit - target)
  const start = Math.min(
    rounds.length - 1,
    (Math.floor((rounds.length - limit) / stride) + 1) * stride
  )
  return rounds.slice(start)
}

/**
 * 把会话转成请求的 messages：只保留「提问 + 有回答的回复」成对的轮次，最后接上本轮提问。
 * 失败或没有回答的轮次不进上下文。续写时末尾再带上本轮 assistant。
 * roundLimit > 0 时先按滞回策略丢掉最早的轮次。
 * tailNotes 贴在提问之前：时间读数、本轮召回等每轮可变的内容都在这里，前缀不受影响。
 * inline 只在服务商走内联通道时传：按附件 id 给出已读好的 base64/正文，历史轮次的附件也走它。
 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  prefix?: AssistantMessage,
  thinking = prefix?.thinking ?? false,
  latestReminder?: string,
  roundLimit = 0,
  tailNotes: string[] = [],
  cardNote = '',
  inline?: ReadonlyMap<string, InlineAttachment>
): MessageParam[] => {
  const messages: MessageParam[] = []
  let previousReminder: string | undefined
  const appendReminder = (reminder: string | undefined) => {
    // 仅在当前分支首次出现或内容变化时插入快照；缺少快照的消息保持原有内容。
    if (reminder && reminder !== previousReminder) {
      messages.push({ role: 'latest_reminder', content: reminder })
      previousReminder = reminder
    }
  }
  for (const [user, reply] of limitRounds(getContextRounds(history), roundLimit)) {
    // 历史提问没有文字、附件也都没有 serverId 时，提问为空，连同回答一起省略。
    if (!user.content && toFileBlocks(user.files, inline).length === 0 && inlineNotes(user.files, inline).length === 0) {
      continue
    }
    appendReminder(reply.latestReminder)
    messages.push(toUserParam(user, '', inline), toAssistantParam(reply))
  }
  // 档案卡单独一条 user 消息，紧跟在固定窗口之后：它是动态内容（会随剧情更新），
  // 所以不进 system；但也不并进当前提问，免得被当成这一轮说的话。
  if (cardNote.trim()) {
    messages.push({ role: 'user', content: cardNote.trim() })
  }
  // 尾部附注（时间读数、本轮召回）拼进提问正文：
  // latest_reminder 只接受「日期,星期,地区,平台,语言」五段，塞自由文本会被整条请求拒绝；
  // 附注放在提问里既不进系统段、也不进历史存储，所以前缀缓存不受影响。
  appendReminder(latestReminder)
  const note = tailNotes
    .map((item) => item.trim())
    .filter(Boolean)
    .join('\n\n')
  messages.push(toUserParam(question, note ? `<附注>\n${note}\n</附注>` : '', inline))
  if (prefix?.prefix) {
    const assistant = toAssistantParam(prefix, true, thinking)
    // 没有非空白正文或有效思考时直接重发原问题，避免服务端拒绝空 Prefill。
    if (
      assistant.content.some(
        (block) =>
          (block.type === 'text' && block.text.trim()) ||
          (block.type === 'thinking' && block.thinking.trim())
      )
    ) {
      messages.push(assistant)
    }
  }
  return messages
}

/** 思考用时（秒），至少 1 秒 */
export const getThinkingSeconds = (startedAt: number, endedAt: number) =>
  Math.max(1, Math.round((endedAt - startedAt) / 1000))
