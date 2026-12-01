/**
 * 连续消息分段器：把一条回复的正文切成多个气泡。
 *
 * 三条硬规则：
 * 1. **代码块 / 块级公式 / 表格 / 列表 / 引用 / 标题 / 分隔线是 atomic 区间**，绝不从内部切开——
 *    切开就是把 Markdown 拆烂，表格切一半会渲染成乱码，代码块切一半会漏出围栏，
 *    `$$` 公式切一半会露出 `\textbf{…}` / `\end{array}$$` 这种裸 LaTeX（用户截图反馈过）；
 * 2. 只在句末标点处切；太短的段并回上一段，太长的段先在逗号处二次切；
 * 3. **纯函数**：同一输入必得同一输出。流式渲染与历史消息共用它，否则同一句话两次进来会显示成不同条数。
 */

/** 一条回复最多拆成几段（再多就像刷屏） */
export const MAX_SEGMENTS = 8
/** 少于这么多字就并回上一段（"嗯。" 不该单独成泡） */
const MIN_SEGMENT_CHARS = 6
/** 单段上限，超了先在逗号处再切 */
const MAX_SEGMENT_CHARS = 120

const SENTENCE_END = new Set(['。', '！', '？', '!', '?', '…', '~', '～'])
const CLOSING = new Set(['”', '’', '"', "'", '」', '』', '）', ')', '】'])
const CLAUSE_END = /[，,；;：:]/

const FENCE = /^\s*```/
const TABLE = /^\s*\|/
const LIST = /^\s{0,3}(?:[-*+]|\d{1,2}[.)])\s+/
const HEADING = /^\s{0,3}#{1,6}\s/
const QUOTE = /^\s{0,3}>/
const HTML_BLOCK = /^\s*<(?:div|p|table|ul|ol|pre|details|section|blockquote|figure)\b/i
/** 块级公式：行首的 $$，到下一个 $$ 为止（公式体里可能有换行） */
const MATH_BLOCK = /^\s*\$\$/
/** 分隔线：整行只有三个以上的短横线 / 星号 / 下划线（允许夹空格） */
const THEMATIC_BREAK = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/

interface Unit {
  text: string
  atomic: boolean
}

/**
 * 公式重排成 `$$\n公式体\n$$`。
 * Markdown 的块级公式要求 `$$` 独占开头那一行；`$$\begin{array}{l}` 这种写法会被解析歪
 * （丢掉 `\begin`、把结尾的 `$$` 留进公式体），KaTeX 报错后整块变成裸 LaTeX。
 * 只改渲染用的分段文本，不影响存下来的原文。
 */
const rewrapMath = (text: string): string => {
  const open = text.indexOf('$$')
  const close = text.lastIndexOf('$$')
  const body = open < 0 || close <= open ? '' : text.slice(open + 2, close).trim()
  return body ? `$$\n${body}\n$$` : text
}

const markerOf = (line: string): RegExp | null => {
  if (TABLE.test(line)) {
    return TABLE
  }
  if (LIST.test(line)) {
    return LIST
  }
  if (HEADING.test(line)) {
    return HEADING
  }
  if (QUOTE.test(line)) {
    return QUOTE
  }
  if (HTML_BLOCK.test(line)) {
    return HTML_BLOCK
  }
  return null
}

/** 逐行扫成「可切」与「不可切」两类单元 */
const toUnits = (lines: string[]): Unit[] => {
  const units: Unit[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      index += 1
      continue
    }
    if (FENCE.test(line)) {
      const buffer = [line]
      index += 1
      while (index < lines.length) {
        buffer.push(lines[index])
        const closing = FENCE.test(lines[index])
        index += 1
        if (closing) {
          break
        }
      }
      units.push({ text: buffer.join('\n'), atomic: true })
      continue
    }
    if (MATH_BLOCK.test(line)) {
      const buffer = [line]
      index += 1
      const open = line.indexOf('$$')
      // 同一行里还出现过第二个 $$ 就是自闭合；否则一直读到带 $$ 的那一行（流式时可能读到底）
      if (line.indexOf('$$', open + 2) < 0) {
        while (index < lines.length) {
          const next = lines[index]
          buffer.push(next)
          index += 1
          if (next.includes('$$')) {
            break
          }
        }
      }
      units.push({ text: rewrapMath(buffer.join('\n')), atomic: true })
      continue
    }
    if (THEMATIC_BREAK.test(line)) {
      units.push({ text: line.trim(), atomic: true })
      index += 1
      continue
    }
    const marker = markerOf(line)
    if (marker) {
      const buffer = [line]
      index += 1
      while (index < lines.length && lines[index].trim() && marker.test(lines[index])) {
        buffer.push(lines[index])
        index += 1
      }
      units.push({ text: buffer.join('\n'), atomic: true })
      continue
    }
    units.push({ text: line, atomic: false })
    index += 1
  }
  return units
}

/** 按句末标点切；同时吞掉紧跟的收尾引号与叠用标点 */
const splitSentences = (text: string): string[] => {
  const flat = text.replace(/\s*\n\s*/g, ' ').trim()
  if (!flat) {
    return []
  }
  const parts: string[] = []
  let buffer = ''
  for (let i = 0; i < flat.length; i += 1) {
    const char = flat[i]
    buffer += char
    if (!SENTENCE_END.has(char)) {
      continue
    }
    while (i + 1 < flat.length && (SENTENCE_END.has(flat[i + 1]) || CLOSING.has(flat[i + 1]))) {
      i += 1
      buffer += flat[i]
    }
    parts.push(buffer.trim())
    buffer = ''
  }
  if (buffer.trim()) {
    parts.push(buffer.trim())
  }
  return parts.filter(Boolean)
}

const hardChunks = (text: string, size: number): string[] => {
  const out: string[] = []
  let rest = text
  while (rest.length > size) {
    // 在窗口内找最后一个句子/分句边界切，避免切出「束。」这种两字孤儿气泡
    const window = rest.slice(0, size)
    let cut = 0
    for (let i = window.length - 1; i >= 0; i -= 1) {
      const char = window[i]
      if (SENTENCE_END.has(char) || CLAUSE_END.test(char)) {
        cut = i + 1
        break
      }
    }
    const take = cut > size / 2 ? cut : size
    out.push(rest.slice(0, take).trim())
    rest = rest.slice(take)
  }
  if (rest.trim()) {
    out.push(rest.trim())
  }
  return out.filter(Boolean)
}

/** 超长段：先在逗号/分号处切，仍超长才硬切 */
const splitLong = (text: string): string[] => {
  if (text.length <= MAX_SEGMENT_CHARS) {
    return [text]
  }
  const out: string[] = []
  let buffer = ''
  for (const char of text) {
    buffer += char
    if (buffer.length >= MAX_SEGMENT_CHARS && CLAUSE_END.test(char)) {
      out.push(buffer.trim())
      buffer = ''
    }
  }
  if (buffer.trim()) {
    out.push(buffer.trim())
  }
  return out.flatMap((part) =>
    part.length > MAX_SEGMENT_CHARS ? hardChunks(part, MAX_SEGMENT_CHARS) : [part]
  )
}

/** 英文单词之间并段要补空格，中文不用 */
const needsSpace = (left: string, right: string): boolean =>
  /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)

export const segmentReply = (markdown: string): string[] => {
  if (!markdown || !markdown.trim()) {
    return []
  }
  const pieces: Unit[] = []
  for (const unit of toUnits(markdown.split(/\r?\n/))) {
    if (unit.atomic) {
      pieces.push({ text: unit.text.trim(), atomic: true })
      continue
    }
    for (const sentence of splitSentences(unit.text)) {
      for (const part of splitLong(sentence)) {
        pieces.push({ text: part, atomic: false })
      }
    }
  }
  const merged: Unit[] = []
  for (const piece of pieces) {
    if (!piece.text) {
      continue
    }
    const previous = merged.length > 0 ? merged[merged.length - 1] : null
    /**
     * 并入上一段的三个前提：自己是正文、自己是短句、且并完不会把上一段撑爆。
     * 第三条是关键——没有它，超长句刚被硬切开，尾巴那截短句又会把它拼回一整段。
     */
    if (
      previous !== null &&
      !piece.atomic &&
      piece.text.length < MIN_SEGMENT_CHARS &&
      previous.text.length + piece.text.length <= MAX_SEGMENT_CHARS
    ) {
      // 上一段是代码块/表格时用空行接，直接贴上去会把围栏或表格行破坏掉
      const joiner = previous.atomic ? '\n\n' : needsSpace(previous.text, piece.text) ? ' ' : ''
      previous.text = `${previous.text}${joiner}${piece.text}`
      continue
    }
    merged.push({ ...piece })
  }
  if (merged.length > MAX_SEGMENTS) {
    return [
      ...merged.slice(0, MAX_SEGMENTS - 1).map((unit) => unit.text),
      merged
        .slice(MAX_SEGMENTS - 1)
        .map((unit) => unit.text)
        .join('\n\n'),
    ]
  }
  return merged.map((unit) => unit.text)
}
