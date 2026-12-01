import { showToast } from '../../components/base/toastState.js'
import { chat, diagRecord, emit, hasChatBridge } from '../../platform/index.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import { parseRoleCardBundle } from './cardFile.js'
import type { Role } from './contract.js'
import { uniqueName } from './inbox.js'
import { upsertRole, useRoles } from './store.js'

/**
 * 回复里的「gaia-role」代码块 → 角色库。
 *
 * 内置 Gaia 的 character-card 技能（presets.ts 的 SKILL_CHARACTER_CARD）第 4 节要求模型
 * 收尾时输出一段 ```gaia-role 的 JSON，并写着「会被机器读取并存进角色库」。
 * 这个文件就是那个读取端：一轮回复落定后扫最后一条回答，解析成功才入库。
 *
 * 三条纪律：
 * 1. 只认**已结束**（status=done）的最后一条回答——流式中或半截的块不碰；
 * 2. 同名且系统提示词一模一样视为「同一张卡」，不重复建角色（重新生成不会刷出两份）；
 * 3. 不自动切角色：切角色会 newChat() 打断当前对话，只用 toast 告诉用户在哪切。
 */

/** 技能约定的围栏语言名；大小写不敏感，取最后一个块（技能要求只输出一个） */
const CARD_FENCE = /```[ \t]*gaia-role[ \t]*\r?\n([\s\S]*?)```/gi

/** 从回复正文里取出角色卡 JSON；没有（或块是空的）返回 null */
export const extractRoleCardJson = (text: string): string | null => {
  let found: string | null = null
  for (const match of text.matchAll(CARD_FENCE)) {
    const body = match[1].trim()
    if (body) {
      found = body
    }
  }
  return found
}

const replyText = (message: AssistantMessage): string =>
  message.blocks.reduce((text, block) => (block.type === 'text' ? text + block.text : text), '')

/** 同一张卡：名字与系统提示词都相同。用户改过再要一张，会按「同名不合并」新建 */
const alreadyStored = (role: Role): boolean =>
  useRoles
    .getState()
    .roles.some((item) => item.name === role.name && item.systemPrompt === role.systemPrompt)

export const ingestRoleCardFromReply = async (sessionId: string): Promise<void> => {
  if (!hasChatBridge()) {
    return
  }
  const messages = chat().getMessages(sessionId)
  const last = [...messages].reverse().find((message) => message.role === 'assistant')
  if (!last || last.role !== 'assistant' || last.status !== 'done') {
    return
  }
  const json = extractRoleCardJson(replyText(last))
  if (json === null) {
    return
  }
  const bundle = parseRoleCardBundle(json)
  if (!bundle) {
    // 块在但读不出来：给一句提示，别让用户以为已经入库
    diagRecord('warn', 'roles', '回复里的角色卡块解析失败（JSON 不合法或缺 name）', json.slice(0, 300))
    showToast('角色卡代码块读不出来（不是有效 JSON 或缺名字），没有存进角色库')
    return
  }
  if (alreadyStored(bundle.role)) {
    showToast(`角色「${bundle.role.name}」和角色库里那张一模一样，没有重复创建`)
    return
  }
  const role = { ...bundle.role, name: uniqueName(bundle.role.name) }
  try {
    await upsertRole(role)
  } catch (error) {
    diagRecord('error', 'roles', '回复里的角色卡保存失败', error)
    showToast(`角色「${role.name}」保存失败（本地存储写入出错）`)
    return
  }
  const { sessionCard, memoryFiles } = bundle.extras
  if (sessionCard || memoryFiles.length > 0) {
    emit('roles:cardExtras', {
      roleId: role.id,
      roleName: role.name,
      sessionCard,
      memoryFiles,
    })
  }
  diagRecord('info', 'roles', `从回复里收下角色卡「${role.name}」`)
  showToast(`角色「${role.name}」已存入角色库，侧栏底部可切换`)
}
