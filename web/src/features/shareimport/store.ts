import { create } from 'zustand'
import { showToast } from '../../components/base/toastState.js'
import { diagRecord, emit } from '../../platform/index.js'
import { insertImportedSession } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { SHARE_ERROR_TEXT, parseShareLink, type ShareError } from './contract.js'
import { fetchShare } from './fetchShare.js'
import { shareToSession } from './parse.js'
import { runRolePack } from './pack/run.js'

type Phase = 'idle' | 'loading' | 'generating' | 'error'

type ShareImportState = {
  open: boolean
  phase: Phase
  /** 失败原因（已经是中文文案） */
  error: string
  /** 已导入、等着生成角色卡的那条会话；失败后可重试 */
  pending: { session: Session; title: string } | null
}

export const useShareImport = create<ShareImportState>(() => ({
  open: false,
  phase: 'idle',
  error: '',
  pending: null,
}))

export const openShareImport = (): void => {
  useShareImport.setState({ open: true, phase: 'idle', error: '', pending: null })
}

export const closeShareImport = (): void => {
  useShareImport.setState({ open: false })
}

const fail = (error: ShareError | 'storage'): void => {
  const text = error === 'storage' ? '本地存储写入失败，请重试' : SHARE_ERROR_TEXT[error]
  useShareImport.setState({ phase: 'error', error: text })
  diagRecord('warn', 'import', `分享导入失败：${text}`)
}

/** 生成角色卡（可选步骤）：成功后关页并把设置页一起退出，回到自动新建的会话上 */
const packRoleCard = async (session: Session, title: string): Promise<void> => {
  useShareImport.setState({ phase: 'generating', error: '', pending: { session, title } })
  const outcome = await runRolePack({ session, title })
  if (!outcome.ok) {
    useShareImport.setState({ phase: 'error', error: `角色卡生成失败：${outcome.message}` })
    return
  }
  useShareImport.setState({ open: false, phase: 'idle', error: '', pending: null })
  emit('shareimport:done')
  showToast(outcome.message)
}

/** 失败后重试：会话已经在库里，只重跑生成那一步 */
export const retryRolePack = async (): Promise<void> => {
  const { pending, phase } = useShareImport.getState()
  if (!pending || phase === 'generating') {
    return
  }
  await packRoleCard(pending.session, pending.title)
}

/**
 * 粘一条分享链接 → 拉取 → 转换 → 落成新会话；
 * withRoleCard 时再顺手生成一个角色（失败不影响已导入的会话）。
 */
export const submitShareLink = async (
  input: string,
  options: { withRoleCard?: boolean } = {}
): Promise<void> => {
  if (useShareImport.getState().phase === 'loading' || useShareImport.getState().phase === 'generating') {
    return
  }
  const parsed = parseShareLink(input)
  if (!parsed.ok) {
    fail('bad-link')
    return
  }
  useShareImport.setState({ phase: 'loading', error: '', pending: null })
  const fetched = await fetchShare(parsed.shareId)
  if (!fetched.ok) {
    fail(fetched.error)
    return
  }
  const converted = shareToSession(fetched.data)
  if (!converted.ok) {
    fail(converted.error)
    return
  }
  if (!(await insertImportedSession(converted.session))) {
    fail('storage')
    return
  }
  const count = converted.session.messages.length
  diagRecord('info', 'import', `分享导入完成，共 ${count} 条消息`, parsed.shareId)
  if (options.withRoleCard) {
    await packRoleCard(converted.session, converted.session.title)
    return
  }
  useShareImport.setState({ open: false, phase: 'idle', error: '' })
  emit('shareimport:done')
  showToast(`已导入 ${count} 条消息`)
}
