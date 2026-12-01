/** 档案卡形状与 memory 积木的 SessionCard 一致（这里只按字段拼，不 import 别的积木） */
type PackSessionCard = {
  characters: { name: string; age: string; role: string; speech: string; address: string }[]
  relation: string
  world: string[]
  plot: string
  threads: string[]
  covered: number
  updatedAt: number
}

/** 与 build-pack.py 对齐的上限（写错会低估成本或撑爆注入预算） */
const MAX_DESCRIPTION = 6000
const MAX_FIRST_MES = 1500
const MAX_PROFILE = 1500
const MAX_CARD_CHARS = 4
const MAX_CARD_WORLD = 6
const MAX_CARD_THREADS = 5
const MAX_MEMORY_FILES = 6
const MAX_MEMORY_CONTENT = 1000
const DEFAULT_TEMPERATURE = 1

const asString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const clamp = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit)}\n（已截断）` : text

const asList = (value: unknown, limit: number): string[] =>
  Array.isArray(value)
    ? value
        .map((item) => asString(item))
        .filter(Boolean)
        .slice(0, limit)
    : []

export type PackResult =
  | { ok: true; card: string; name: string; warnings: string[] }
  | { ok: false; message: string }

const readSessionCard = (value: unknown): PackSessionCard | null => {
  if (!value || typeof value !== 'object') {
    return null
  }
  const record = value as Record<string, unknown>
  const characters = Array.isArray(record.characters)
    ? record.characters
        .map((item) => (item && typeof item === 'object' ? (item as Record<string, unknown>) : {}))
        .map((item) => ({
          name: asString(item.name),
          age: asString(item.age),
          role: asString(item.role),
          speech: asString(item.speech),
          address: asString(item.address),
        }))
        .filter((item) => item.name)
        .slice(0, MAX_CARD_CHARS)
    : []
  const plot = asString(record.plot)
  if (characters.length === 0 && !plot) {
    return null
  }
  return {
    characters,
    relation: asString(record.relation),
    world: asList(record.world, MAX_CARD_WORLD),
    plot,
    threads: asList(record.threads, MAX_CARD_THREADS),
    covered: 0,
    updatedAt: Date.now(),
  }
}

type MemoryFile = { path: string; title: string; description: string; content: string }

const readMemoryFiles = (value: unknown): MemoryFile[] => {
  if (!Array.isArray(value)) {
    return []
  }
  const files: MemoryFile[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const record = item as Record<string, unknown>
    const path = asString(record.path)
    const content = clamp(asString(record.content), MAX_MEMORY_CONTENT)
    // 路径规则与记忆库一致：以 / 开头、以 .md 结尾（原文摘抄 /archive/ 不收）
    if (!/^\/[A-Za-z0-9_\-./]+\.md$/.test(path) || path.startsWith('/archive/') || !content) {
      continue
    }
    files.push({
      path,
      title: asString(record.title).slice(0, 20) || path.split('/').pop()?.replace(/\.md$/, '') || '记忆',
      description: asString(record.description).slice(0, 60),
      content,
    })
    if (files.length >= MAX_MEMORY_FILES) {
      break
    }
  }
  return files
}

/** 平台名/泛称不能当角色名（模型常把会话里的助手身份当名字） */
const RESERVED_NAMES = /^(deepseek|chatgpt|gpt|claude|gemini|ai|assistant|助手|用户|user)$/i

const fallbackFromTitle = (title: string): string => {
  const cleaned = title.replace(/[（(].*?[）)]/g, '').replace(/\s+/g, '').trim()
  return cleaned.slice(0, 12) || '导入的角色'
}

/**
 * 模型输出 → 可导入的 chara_card_v2 卡（JSON 文本）。
 * 解析不了或不合法返回原因；能解析就按上限截断并拼上夹带（profile / temperature / sessionCard / memoryFiles）。
 */
export const buildRoleCard = (
  raw: string,
  fallbackName: string,
  covered: number
): PackResult => {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) {
    return { ok: false, message: '模型没有输出 JSON' }
  }
  let value: unknown
  try {
    value = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return { ok: false, message: '模型输出的 JSON 解析失败' }
  }
  if (!value || typeof value !== 'object') {
    return { ok: false, message: '模型输出的不是对象' }
  }
  const record = value as Record<string, unknown>
  const proposed = asString(record.name).slice(0, 24)
  // 平台名/泛称当名字等于没名字：退回会话标题
  const name = !proposed || RESERVED_NAMES.test(proposed) ? fallbackFromTitle(fallbackName) : proposed
  const description = asString(record.description)
  if (!description) {
    return { ok: false, message: '模型没有写系统提示词（description）' }
  }
  const firstMes = asString(record.first_mes)
  const profile = asString(record.profile)
  const rawTemperature = typeof record.temperature === 'number' ? record.temperature : DEFAULT_TEMPERATURE
  const temperature = Math.min(2, Math.max(0, Number.isFinite(rawTemperature) ? rawTemperature : DEFAULT_TEMPERATURE))
  const sessionCard = readSessionCard(record.sessionCard)
  const memoryFiles = readMemoryFiles(record.memoryFiles)

  const warnings: string[] = []
  if (description.length > MAX_DESCRIPTION) {
    warnings.push('系统提示词超长已截断')
  }
  if (memoryFiles.length === 0) {
    warnings.push('没有可用的记忆文件')
  }
  // description 里出现本场对话的指代，说明模型把剧情写进了长期设定（方法明令禁止）
  if (/(刚刚那|这张截图|那条消息|上一张图|你刚才发的|用户刚才发)/.test(description)) {
    warnings.push('系统提示词里混进了本场对话的指代')
  }

  const card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name,
      description: clamp(description, MAX_DESCRIPTION),
      personality: '',
      scenario: '',
      first_mes: clamp(firstMes, MAX_FIRST_MES),
      mes_example: '',
      creator_notes: '由分享会话自动生成（初稿）：硬设定请自己核对一遍再长期使用。',
      system_prompt: clamp(description, MAX_DESCRIPTION),
      post_history_instructions: '',
      tags: [],
      alternate_greetings: [],
      character_book: null,
      extensions: {
        gaia: {
          profile: clamp(profile, MAX_PROFILE),
          temperature,
          skills: [],
          sessionCard: sessionCard ? { ...sessionCard, covered } : null,
          memoryFiles,
        },
      },
    },
  }
  return { ok: true, card: JSON.stringify(card), name, warnings }
}
