import { currentApiTarget } from '../../../platform/index.js'
import type { Session } from '../../../services/chat/types.js'

/** 素材估算：与 Gaia 全局一致的粗算（ceil(字数 / 1.6)） */
const CHARS_PER_TOKEN = 1.6
/** 超出上下文上限时的退化抽样：开头 + 结尾 */
const HEAD_LIMIT = 150
const TAIL_LIMIT = 450
const ATTACHMENT_PLACEHOLDER = /（这条消息带 \d+ 个附件，未随分享导入）\n?/g

export type Material = {
  text: string
  lines: number
  truncated: boolean
}

/**
 * 把会话正文拼成素材：#1 用户：… / #2 助手：…
 * 只取正文（思考块是模型产物，不是设定，也省 token）；附件占位行去掉。
 */
export const buildMaterial = (session: Session): Material => {
  const rows: string[] = []
  for (const message of session.messages) {
    if (message.role === 'user') {
      const body = message.content.replace(ATTACHMENT_PLACEHOLDER, '').trim()
      if (body) {
        rows.push(`#${rows.length + 1} 用户：${body}`)
      }
      continue
    }
    const parts: string[] = []
    for (const block of message.blocks) {
      if (block.type === 'text') {
        parts.push(block.text)
      }
    }
    const body = parts.join('').trim()
    if (body) {
      rows.push(`#${rows.length + 1} 助手：${body}`)
    }
  }
  const limit = (currentApiTarget()?.contextLimit ?? 1_000_000) * 0.75
  const estimate = Math.ceil(rows.join('\n').length / CHARS_PER_TOKEN)
  if (estimate <= limit) {
    return { text: rows.join('\n'), lines: rows.length, truncated: false }
  }
  // 只有真的会撞上下文上限时才截断：留开头定设定、留结尾定当前剧情
  const head = rows.slice(0, HEAD_LIMIT)
  const tail = rows.slice(-TAIL_LIMIT)
  return {
    text: [...head, '（中间略去若干条）', ...tail].join('\n'),
    lines: head.length + tail.length,
    truncated: true,
  }
}

export const PACK_SYSTEM = `你是把一条已经写了几百上千轮的会话，整理成「角色卡 + 会话档案 + 记忆文件」的人。

## 第一步：先判断这条会话是哪一类

- **角色扮演**：有明确的人物（有名字、有称呼、有情节推进）→ 走「角色卡」路线。
- **不是角色扮演**（在问问题、查资料、聊应用、讨论事情）→ 走「风格卡」路线：
  把这条会话里助手的**回答方式**固化成角色，不要硬编一个人物。

## 三条硬纪律（违反就不要写）

1. 只认用户自己打出来的设定。会话里助手写的「人设总结」不算事实；年龄/职业/地名这类原文没给的留空，不要猜。
2. 口吻靠逐字原句，不靠形容词。形容词（温柔/霸道/高冷）不许出现在「说话方式」里，要写他会怎么说。
3. 禁止清单要具体到能执行：「不替用户说话」「不跳时间」「不列 1234」「不自称 AI」。

## 写 description 时不许做的事

- **不许把这一场对话写进去**：禁止「刚刚」「上一句」「这张截图」「用户说」这类本场指代。
  description 只写**长期稳定**的东西：是谁、怎么说话、什么会让他变、禁止什么、逐字样本。
- **这一场在聊什么、停在哪，只能写进 sessionCard.plot**。
- 名字不许用：DeepSeek、ChatGPT、Claude、Gemini、AI、助手、assistant、用户、User。
  角色扮演就写人物的本名（不是称号）；风格卡就用会话标题里最具体的那个词。

## 记忆文件怎么写

- 记忆是**全局**的：\`/profile.md\`（用户是谁）与 \`/preferences.md\`（怎么回答）已存在时会被跳过，所以
  **至少要给一条按角色隔离的**：\`/people/<角色名>.md\`（人设事实）或 \`/topics/<主题>.md\`（硬设定）。
- 一行一条事实，别写成散文，单条 ≤ 1000 字。
- 不要放原文摘抄，不要出现 /archive/。

输出只有一个 JSON，不要代码块标记、不要解释、不要多余文字。字段：
{
  "name": "角色本名（不是称号，不可是平台名）",
  "description": "角色卡正文（= 系统提示词，1200–3000 字）。角色扮演：身份与来历 / 两副面孔 / 说话与称呼 / 情绪逻辑 / 身体与习惯 / ## 硬性禁止 / ## 说话样本（逐字原句 3–5 组）。风格卡：身份（你是什么样的回答者）/ 回答结构 / 语气与用词 / 边界（不做什么）/ ## 回答样本（逐字原句 3–5 条）",
  "first_mes": "开场白（150–400 字，动作与台词混排；它决定之后的回复密度）",
  "profile": "用户是谁（300–500 字）：身份、处境、称呼、怕什么，只写原文有的",
  "temperature": 1.1,
  "sessionCard": {
    "characters": [{"name": "","age": "","role": "","speech": "","address": ""}],
    "relation": "主角与用户的关系，一段话",
    "world": ["世界要点，最多 6 条"],
    "plot": "这一场停在哪（一句话，写当前状态，不写流水账）",
    "threads": ["未完成线索，最多 5 条"]
  },
  "memoryFiles": [
    {"path": "/people/<角色名>.md", "title": "<角色名>", "description": "人设事实", "content": "一行一条"},
    {"path": "/topics/<主题>.md", "title": "<主题>", "description": "硬设定", "content": "一行一条"},
    {"path": "/profile.md", "title": "用户档案", "description": "一句话说明", "content": "一行一条"},
    {"path": "/preferences.md", "title": "回复偏好", "description": "格式与禁区", "content": "一行一条"}
  ]
}

数量硬上限：characters ≤ 4、world ≤ 6、threads ≤ 5、memoryFiles ≤ 6；每条记忆 content ≤ 1000 字。
sessionCard 里放这一场的剧情，不要放长期设定；description 里放长期设定，不要放这一场。`

export const packPrompt = (material: Material, title: string): string => `${material.truncated ? '（注意：会话太长，中间已省略若干条，只有开头与结尾）\n' : ''}会话标题：${title}
素材共 ${material.lines} 条，按 #序号 排列：

<conversation>
${material.text}
</conversation>

按上面的字段输出 JSON。`
