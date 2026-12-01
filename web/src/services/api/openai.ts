/**
 * OpenAI Chat Completions 兼容协议：请求体转换 + 流式解析。
 *
 * 上层（chat/store）本来只会拼 Anthropic 形请求体（system / messages / thinking / tools），
 * 这里把它翻译成 OpenAI 形；响应再翻译回 MessageStreamEvent，回复归并层完全不用改。
 *
 * 附件：
 * - 图片发 image_url（base64 data: 或原始 http 地址），这是 OpenAI 兼容各家都认的形态；
 * - 文档（PDF、Office）在这条协议上没有通用形态，降级为「[文件]」占位——
 *   需要真发文档时切回 DeepSeek 官方（Files API）或 Anthropic 原生（base64 document）。
 *
 * 已知取舍（P1）：
 * - 历史思考块按用户确认的方案以纯文本并入 assistant 正文（不带 signature）；
 * - latest_reminder 是 DeepSeek 专属角色，合并进下一条 user 消息。
 */
import { diagRecord, type ApiTarget } from '../../platform/index.js'
import { readServerSentEvents } from './sse.js'
import type {
  CreateMessageRequest,
  MessageStreamEvent,
  MessageUsage,
  StopReason,
} from './types.js'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 图片块的 base64 地址；没有 data 时返回空串 */
const imageUrl = (block: Record<string, unknown>): string => {
  const source = isRecord(block.source) ? block.source : null
  if (!source) {
    return ''
  }
  if (source.type === 'base64') {
    const mediaType = typeof source.media_type === 'string' ? source.media_type : 'image/png'
    const data = typeof source.data === 'string' ? source.data : ''
    return data ? `data:${mediaType};base64,${data}` : ''
  }
  // Files API 的 file_id 在这条协议上取不到内容，只能留占位
  return ''
}

type OpenAiPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

/** 单个内容块 → OpenAI 多模态片段；不认识的服务端块直接丢弃 */
const blockParts = (block: unknown): OpenAiPart[] => {
  if (!isRecord(block)) {
    return []
  }
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' && block.text ? [{ type: 'text', text: block.text }] : []
    case 'thinking':
      return typeof block.thinking === 'string' && block.thinking
        ? [{ type: 'text', text: block.thinking }]
        : []
    case 'image': {
      const url = imageUrl(block)
      return url ? [{ type: 'image_url', image_url: { url } }] : [{ type: 'text', text: '[图片]' }]
    }
    case 'document':
      return [{ type: 'text', text: '[文件]' }]
    default:
      return []
  }
}

/** 消息内容（字符串或内容块数组）→ 多模态片段数组 */
const contentParts = (content: unknown): OpenAiPart[] => {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) {
    return []
  }
  return content.flatMap(blockParts)
}

/** 纯文本视图：没有图片时仍发字符串，避免个别服务商不认数组形态 */
const partsText = (parts: OpenAiPart[]): string =>
  parts
    .map((part) => (part.type === 'text' ? part.text : '[图片]'))
    .filter((part) => part !== '')
    .join('\n\n')

type PlainMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string | OpenAiPart[]
}

/** 有图片就用数组形态，否则退回纯字符串（兼容面最大） */
const messageContent = (parts: OpenAiPart[]): string | OpenAiPart[] =>
  parts.some((part) => part.type === 'image_url') ? parts : partsText(parts)

export type OpenAiBody = {
  model: string
  messages: PlainMessage[]
  stream: true
  temperature?: number
  stream_options?: { include_usage: boolean }
}

/**
 * Anthropic 形请求体 → OpenAI 请求体。
 * withUsage 控制是否带 stream_options（个别服务商不认这个字段，失败时由调用方重试一次不带它的）。
 */
export const toOpenAiBody = (body: CreateMessageRequest, withUsage: boolean): OpenAiBody => {
  const messages: PlainMessage[] = []
  if (body.system.trim()) {
    messages.push({ role: 'system', content: body.system.trim() })
  }
  // latest_reminder 只能紧跟下一条 user 消息落地（DeepSeek 专属角色，OpenAI 侧没有）
  let reminder: OpenAiPart[] = []
  for (const message of body.messages) {
    if (message.role === 'latest_reminder') {
      reminder = contentParts(message.content)
      continue
    }
    const parts = contentParts(message.content)
    const merged = reminder.length > 0 && parts.length > 0 ? [...reminder, { type: 'text' as const, text: '' }, ...parts] : reminder.length > 0 ? reminder : parts
    if (message.role === 'user') {
      reminder = []
      if (merged.length > 0) {
        messages.push({ role: 'user', content: messageContent(merged) })
      }
      continue
    }
    if (message.role === 'assistant' && merged.length > 0) {
      messages.push({ role: 'assistant', content: messageContent(merged) })
    }
  }
  const request: OpenAiBody = { model: body.model, messages, stream: true }
  if (typeof body.temperature === 'number') {
    request.temperature = body.temperature
  }
  if (withUsage) {
    request.stream_options = { include_usage: true }
  }
  return request
}

/** 聊天地址：baseUrl 已含版本段（如 /v1），chatPath 为 /chat/completions */
export const openAiUrl = (target: ApiTarget): string => `${target.baseUrl}${target.chatPath}`

const mapStopReason = (reason: string): StopReason => {
  if (reason === 'length') {
    return 'max_tokens'
  }
  if (reason === 'content_filter') {
    return 'refusal'
  }
  return 'end_turn'
}

const countField = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/**
 * 各家的缓存命中字段不一样，这里按「显式程度」依次认，读不到才当 0（宁少不多）：
 * - OpenAI / 火山方舟 / 硅基流动 / 千问新版 / OpenRouter：usage.prompt_tokens_details.cached_tokens
 * - Kimi（月之暗面）、千问旧版：顶层 usage.cached_tokens
 * - DeepSeek 的 OpenAI 兼容模式与多数中转站：顶层 prompt_cache_hit_tokens / prompt_cache_miss_tokens
 */
const readCachedTokens = (usage: Record<string, unknown>): number => {
  const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {}
  return (
    countField(details.cached_tokens) ??
    countField(usage.cached_tokens) ??
    countField(usage.prompt_cache_hit_tokens) ??
    0
  )
}

/**
 * OpenAI usage → 我们的 usage：prompt_tokens 含命中部分，所以未命中 = prompt - cached。
 * 个别服务商只给 hit / miss 两段，没有 prompt_tokens，按两者之和兜底。
 */
const readUsage = (value: unknown): MessageUsage | null => {
  if (!isRecord(value)) {
    return null
  }
  const hit = countField(value.prompt_cache_hit_tokens)
  const miss = countField(value.prompt_cache_miss_tokens)
  const prompt = countField(value.prompt_tokens) ?? (hit !== null && miss !== null ? hit + miss : null)
  if (prompt === null) {
    return null
  }
  const cached = Math.min(readCachedTokens(value), prompt)
  return {
    input_tokens: prompt - cached,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: countField(value.completion_tokens) ?? 0,
  }
}

/** content 可能是字符串，也可能是 Gemini 那种 parts 数组；取不到文本时返回空串 */
const textOf = (value: unknown): string => {
  if (typeof value === 'string') {
    return value
  }
  if (!Array.isArray(value)) {
    return ''
  }
  return value
    .map((part) => {
      if (typeof part === 'string') {
        return part
      }
      if (!isRecord(part)) {
        return ''
      }
      if (typeof part.text === 'string') {
        return part.text
      }
      return typeof part.content === 'string' ? part.content : ''
    })
    .join('')
}

/** 思考内容：DeepSeek 系用 reasoning_content，Gemini 系中转站常用 reasoning */
const reasoningOf = (value: Record<string, unknown>): string => {
  if (typeof value.reasoning_content === 'string') {
    return value.reasoning_content
  }
  return typeof value.reasoning === 'string' ? value.reasoning : ''
}

/** 诊断用：只报形状不报正文，避免把用户内容写进日志 */
const shapeOf = (payload: Record<string, unknown>): string => {
  const keys = Object.keys(payload).slice(0, 6).join(',')
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const choice = isRecord(choices[0]) ? choices[0] : null
  const delta = choice && isRecord(choice.delta) ? choice.delta : null
  const content = delta
    ? Array.isArray(delta.content)
      ? 'array'
      : typeof delta.content
    : choice
      ? typeof choice.text
      : 'none'
  return [
    `keys=[${keys}]`,
    `choices0=[${choice ? Object.keys(choice).slice(0, 6).join(',') : '-'}]`,
    `delta=[${delta ? Object.keys(delta).slice(0, 6).join(',') : '-'}]`,
    `content=${content}`,
    `finish=${choice && typeof choice.finish_reason === 'string' ? choice.finish_reason : '-'}`,
  ].join(' ')
}

/**
 * 在 SSE 解析外面抄一份原始文本：中转站偶尔「content-type 说是 SSE、正文却是整段 JSON」，
 * 这种 body 里没有 `data:` 前缀，SSE 解析器一个事件都读不到，必须按非流式响应兜底。
 */
const tapText = (
  stream: ReadableStream<Uint8Array>,
  onText: (text: string) => void
): ReadableStream<Uint8Array> => {
  const decoder = new TextDecoder()
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onText(decoder.decode(chunk, { stream: true }))
        controller.enqueue(chunk)
      },
    })
  )
}

/** 整段 JSON（非流式）兜底：把一条完整响应翻译成同一套内容 */
const wholeJsonReply = (
  raw: string
): { reasoning: string; text: string; usage?: MessageUsage; stopReason: StopReason } | null => {
  let payload: unknown
  try {
    payload = JSON.parse(raw.trim())
  } catch {
    return null
  }
  if (!isRecord(payload)) {
    return null
  }
  if ('error' in payload) {
    const error = payload.error
    const message = isRecord(error) && typeof error.message === 'string' ? error.message : ''
    throw new Error(message || '服务商返回了错误')
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const choice = isRecord(choices[0]) ? choices[0] : null
  const message = choice && isRecord(choice.message) ? choice.message : null
  const finish = choice && typeof choice.finish_reason === 'string' ? choice.finish_reason : ''
  return {
    reasoning: message ? reasoningOf(message) : choice ? reasoningOf(choice) : '',
    text: message ? textOf(message.content) : choice ? textOf(choice.text) : '',
    usage: readUsage(payload.usage) ?? undefined,
    stopReason: finish ? mapStopReason(finish) : 'end_turn',
  }
}

/**
 * 把 OpenAI 的增量流翻译成 MessageStreamEvent。
 *
 * 中转站各家写法不完全一样，这里都兜住（否则会静默变成"空回复"）：
 * - 正文：`delta.content` 字符串 / `delta.content` 数组（Gemini parts）/ `choice.text`（completions 老形态）/
 *   `choice.message.content`（不回流式、只回一条完整消息）；
 * - 思考：`delta.reasoning_content`（DeepSeek 系）或 `delta.reasoning`（Gemini 系）；
 * - 整段 JSON 冒充 SSE：流里一个事件都没有时，把抄下来的原文按非流式响应解析。
 */
export async function* parseOpenAiStream(
  stream: ReadableStream<Uint8Array>,
  model: string,
  signal?: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  let textIndex = -1
  let thinkingIndex = -1
  let next = 0
  let usage: MessageUsage | undefined
  let stopReason: StopReason = 'end_turn'

  const openThinking = (): MessageStreamEvent => {
    thinkingIndex = next
    next += 1
    return { type: 'content_block_start', index: thinkingIndex, content_block: { type: 'thinking', thinking: '', signature: '' } }
  }
  const closeThinking = (): MessageStreamEvent | null => {
    if (thinkingIndex < 0) {
      return null
    }
    const event: MessageStreamEvent = { type: 'content_block_stop', index: thinkingIndex }
    thinkingIndex = -1
    return event
  }
  const openText = (): MessageStreamEvent => {
    textIndex = next
    next += 1
    return { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } }
  }
  const closeText = (): MessageStreamEvent | null => {
    if (textIndex < 0) {
      return null
    }
    const event: MessageStreamEvent = { type: 'content_block_stop', index: textIndex }
    textIndex = -1
    return event
  }

  yield { type: 'message_start', message: { id: '', model } }

  /** 原始文本只留到第一个可解析事件出现为止；整段 JSON 兜底要看完整 body */
  let raw = ''
  let recording = true
  let events = 0
  let textLength = 0
  let thinkingLength = 0
  const tapped = tapText(stream, (text) => {
    if (recording && raw.length < 1_000_000) {
      raw += text
    }
  })

  for await (const { data } of readServerSentEvents(tapped, signal)) {
    if (data === '[DONE]') {
      break
    }
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      continue
    }
    if (!isRecord(payload)) {
      continue
    }
    events += 1
    if (events === 1) {
      recording = false
      diagRecord('info', 'api', `首帧 ${shapeOf(payload)}`)
    }
    if ('error' in payload) {
      const error = payload.error
      const message = isRecord(error) && typeof error.message === 'string' ? error.message : ''
      diagRecord('error', 'api', `流内错误：${message || '（无错误信息）'}`)
      throw new Error(message || '服务商在流中返回了错误')
    }
    const parsedUsage = readUsage(payload.usage)
    if (parsedUsage) {
      usage = parsedUsage
    }
    const choices = payload.choices
    if (!Array.isArray(choices) || choices.length === 0) {
      continue
    }
    const choice = choices[0]
    if (!isRecord(choice)) {
      continue
    }
    const delta = isRecord(choice.delta) ? choice.delta : null
    const message = isRecord(choice.message) ? choice.message : null
    // 三种写法取并集：流式 delta、整条 message、completions 老形态的 text
    const reasoning = delta ? reasoningOf(delta) : message ? reasoningOf(message) : ''
    const text = delta
      ? textOf(delta.content)
      : message
        ? textOf(message.content)
        : textOf(choice.text)
    if (reasoning) {
      const closed = closeText()
      if (closed) {
        yield closed
      }
      if (thinkingIndex < 0) {
        yield openThinking()
      }
      thinkingLength += reasoning.length
      yield {
        type: 'content_block_delta',
        index: thinkingIndex,
        delta: { type: 'thinking_delta', thinking: reasoning },
      }
    }
    if (text) {
      const closed = closeThinking()
      if (closed) {
        yield closed
      }
      if (textIndex < 0) {
        yield openText()
      }
      textLength += text.length
      yield {
        type: 'content_block_delta',
        index: textIndex,
        delta: { type: 'text_delta', text },
      }
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      stopReason = mapStopReason(choice.finish_reason)
    }
  }
  recording = false

  // 一个事件都没读到：多半是中转站把整段 JSON 塞进了 text/event-stream，按非流式响应再试一次
  if (events === 0) {
    const whole = wholeJsonReply(raw)
    if (whole) {
      diagRecord('warn', 'api', '流里没有 SSE 事件，按整段 JSON 解析')
      if (whole.reasoning) {
        yield openThinking()
        thinkingLength += whole.reasoning.length
        yield {
          type: 'content_block_delta',
          index: thinkingIndex,
          delta: { type: 'thinking_delta', thinking: whole.reasoning },
        }
        const closed = closeThinking()
        if (closed) {
          yield closed
        }
      }
      if (whole.text) {
        yield openText()
        textLength += whole.text.length
        yield {
          type: 'content_block_delta',
          index: textIndex,
          delta: { type: 'text_delta', text: whole.text },
        }
        const closed = closeText()
        if (closed) {
          yield closed
        }
      }
      usage = whole.usage ?? usage
      stopReason = whole.stopReason
      diagRecord(
        'info',
        'api',
        `整段 JSON 解析 正文长度=${textLength} 思考=${thinkingLength > 0 ? '有' : '无'} finish=${stopReason} usage=${usage ? '有' : '无'}`
      )
      yield {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage,
      }
      yield { type: 'message_stop' }
      return
    }
    diagRecord('warn', 'api', `流里没有可解析事件 body=${raw.trim() ? '非空但不是 JSON' : '空'}`)
  }

  const closedThinking = closeThinking()
  if (closedThinking) {
    yield closedThinking
  }
  const closedText = closeText()
  if (closedText) {
    yield closedText
  }
  diagRecord(
    'info',
    'api',
    `流结束 事件=${events} 正文长度=${textLength} 思考=${thinkingLength > 0 ? '有' : '无'} finish=${stopReason} usage=${usage ? '有' : '无'}`
  )
  yield {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage,
  }
  yield { type: 'message_stop' }
}
