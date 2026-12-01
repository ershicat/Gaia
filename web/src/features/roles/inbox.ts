import { emit } from '../../platform/index.js'
import { parseRoleCardBundle } from './cardFile.js'
import { setActiveRole, upsertRole, useRoles } from './store.js'

const pad = (value: number): string => String(value).padStart(2, '0')

/** 同名不合并：自动加日期后缀，避免顶掉用户已经调好的同名角色 */
export const uniqueName = (raw: string): string => {
  const base = raw.trim() || '导入的角色'
  const names = new Set(useRoles.getState().roles.map((role) => role.name))
  if (!names.has(base)) {
    return base
  }
  const now = new Date()
  const stamped = `${base}（分享 ${now.getMonth() + 1}月${now.getDate()}日）`
  if (!names.has(stamped)) {
    return stamped
  }
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${stamped} ${index}`
    if (!names.has(candidate)) {
      return candidate
    }
  }
  return `${base} ${pad(now.getSeconds())}`
}

/**
 * 收到「分享导入顺手生成的角色卡」：解析 → 落库 → 把夹带的档案卡/记忆交给 memory →
 * 切到该角色（装配层监听到角色切换会开一条新会话）。
 * 失败只回执一条原因，不写半个角色。
 */
export const acceptRoleCard = async (payload: {
  card: string
  sourceSessionId: string
}): Promise<void> => {
  const bundle = parseRoleCardBundle(payload.card)
  if (!bundle) {
    emit('shareimport:roleCardResult', { ok: false, message: '角色卡解析失败（不是有效的 JSON 或没有名字）' })
    return
  }
  const role = { ...bundle.role, name: uniqueName(bundle.role.name) }
  try {
    await upsertRole(role)
  } catch (error) {
    console.error('[roles] 保存生成的角色失败', error)
    emit('shareimport:roleCardResult', { ok: false, message: '角色保存失败（本地存储写入出错）' })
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
  emit('shareimport:roleCardResult', {
    ok: true,
    message: `角色「${role.name}」已保存${sessionCard ? '，档案卡已就位' : ''}${memoryFiles.length > 0 ? `，记忆 ${memoryFiles.length} 条已提交` : ''}`,
  })
  // 切到新角色：装配层收到 roles:activeChanged 会 newChat()，给用户一条能接着写的会话
  await setActiveRole(role.id)
}
