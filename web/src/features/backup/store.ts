import { create } from 'zustand'
import { showToast } from '../../components/base/toastState.js'
import {
  deleteFile,
  diagError,
  diagRecord,
  hasFileSink,
  isEnabled,
  saveFile,
} from '../../platform/index.js'
import { useChatStore } from '../../services/chat/store.js'
import {
  BACKUP_FIRST_DELAY_MS,
  BACKUP_INTERVAL_MS,
  BACKUP_KEEP,
  BACKUP_MAX_BYTES,
  BACKUP_THROTTLE_MS,
  formatBytes,
  readStored,
  snapshotName,
  writeStored,
  type SnapshotMeta,
} from './contract.js'
import { buildSnapshot } from './snapshot.js'

type BackupState = {
  /** 详情页是否打开 */
  open: boolean
  enabled: boolean
  busy: boolean
  snapshots: SnapshotMeta[]
  /** 最近一次失败原因；空串表示没有失败 */
  error: string
}

export const useBackup = create<BackupState>(() => ({
  open: false,
  enabled: true,
  busy: false,
  snapshots: [],
  error: '',
}))

export const openBackupPage = (): void => {
  useBackup.setState({ open: true, error: '' })
}

export const closeBackupPage = (): void => {
  useBackup.setState({ open: false })
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

/** 数据指纹：会话数 + 最大更新时间 + 标题总长，任何一条变动都会让指纹变 */
const fingerprintOf = (): string => {
  const { sessions } = useChatStore.getState()
  let updated = 0
  let titleChars = 0
  for (const session of sessions) {
    if (session.updatedAt > updated) {
      updated = session.updatedAt
    }
    titleChars += session.title.length
  }
  return `${sessions.length}:${updated}:${titleChars}`
}

/**
 * 顺带再申请一次持久化存储。WebView 实测会硬拒（见 docs/存储保护-实现方案.md），
 * 所以这里只是尽力而为 + 记一条诊断，不再在界面上单独占一行。
 */
const requestPersistQuiet = (): void => {
  const storage = (globalThis.navigator as { storage?: { persist?: () => Promise<boolean> } } | undefined)
    ?.storage
  if (!storage?.persist) {
    return
  }
  void storage
    .persist()
    .then((granted) => diagRecord('info', 'storage', `持久化存储 ${granted ? '已授予' : '被拒绝'}`, 'boot'))
    .catch(() => {})
}

let booted = false

/** 启动：读记录、顺带申请持久化、排定时检查（首次 1 分钟后，之后每 30 分钟） */
export const initBackup = (): void => {
  if (booted || !isEnabled('backup')) {
    return
  }
  booted = true
  const stored = readStored()
  useBackup.setState({ enabled: stored.enabled, snapshots: stored.snapshots })
  requestPersistQuiet()
  window.setTimeout(() => void autoCheck(), BACKUP_FIRST_DELAY_MS)
  window.setInterval(() => void autoCheck(), BACKUP_INTERVAL_MS)
}

/** 开关：默认开；关掉后不再自动写，已有快照不动 */
export const setBackupEnabled = (enabled: boolean): void => {
  const stored = readStored()
  writeStored({ ...stored, enabled })
  useBackup.setState({ enabled })
  if (enabled) {
    window.setTimeout(() => void autoCheck(), 0)
  }
}

const autoCheck = async (): Promise<void> => {
  const { enabled, busy, snapshots } = useBackup.getState()
  if (!enabled || busy || !hasFileSink()) {
    return
  }
  const chat = useChatStore.getState()
  if (!chat.ready || chat.importingHistory || Object.keys(chat.streaming).length > 0) {
    return
  }
  const last = snapshots[0]?.at ?? 0
  if (Date.now() - last < BACKUP_THROTTLE_MS) {
    return
  }
  const stored = readStored()
  const fingerprint = fingerprintOf()
  if (fingerprint === stored.fingerprint) {
    return
  }
  // 这份数据已经判过「正文超上限」：别每次启动都把十几 MB 正文重新拼一遍
  if (stored.tooLarge?.fingerprint === fingerprint) {
    return
  }
  await runBackup(false)
}

/**
 * 写一份快照：文字版 ZIP → 「下载/Gaia」→ 只留最近 BACKUP_KEEP 份。
 * manual 表示用户点了「立即备份」，不受 30 分钟节流限制，并给 Toast。
 */
export const runBackup = async (manual: boolean): Promise<boolean> => {
  const state = useBackup.getState()
  if (state.busy || (!manual && !state.enabled)) {
    return false
  }
  if (!hasFileSink()) {
    useBackup.setState({ error: '当前环境不支持落盘，无法备份' })
    return false
  }
  const chat = useChatStore.getState()
  if (!chat.ready || chat.importingHistory) {
    if (manual) {
      showToast('正在导入历史，稍后再备份')
    }
    return false
  }
  useBackup.setState({ busy: true, error: '' })
  try {
    const snapshot = await buildSnapshot()
    if (snapshot.kind === 'tooLarge') {
      // 超过上限就到此为止：再往下就是整份 ZIP + base64 过桥，主线程会卡死、内存会翻几倍
      const limit = formatBytes(BACKUP_MAX_BYTES)
      diagRecord(
        'warn',
        'backup',
        `自动备份已跳过：正文超过 ${limit} 上限`,
        `已读到 ${formatBytes(snapshot.bytes)}，不再继续打包`
      )
      useBackup.setState({
        error: `正文已超过 ${limit} 上限，自动备份不再生成（聊天不受影响；需要存档请用「设置 → 数据管理」手动导出）`,
      })
      // 把「这份数据已超限」记下来：指纹没变就不再重扫，避免每次启动都重拼十几 MB
      writeStored({
        ...readStored(),
        tooLarge: { fingerprint: fingerprintOf(), bytes: snapshot.bytes, at: Date.now() },
      })
      return false
    }
    const bytes = new Uint8Array(await snapshot.blob.arrayBuffer())
    const name = snapshotName(new Date())
    if (!saveFile(name, toBase64(bytes))) {
      throw new Error('没有可用的落盘通道')
    }
    const stored = readStored()
    const next = [
      { name, at: Date.now(), bytes: bytes.length, sessions: snapshot.sessions },
      ...stored.snapshots.filter((item) => item.name !== name),
    ]
    // 超出保留份数的旧快照删掉（原生只能删本应用自己写的文件）
    for (const item of next.slice(BACKUP_KEEP)) {
      deleteFile(item.name)
    }
    const kept = next.slice(0, BACKUP_KEEP)
    writeStored({ enabled: stored.enabled, snapshots: kept, fingerprint: fingerprintOf() })
    useBackup.setState({ snapshots: kept })
    diagRecord(
      'info',
      'backup',
      `快照已写入 ${name}`,
      `${snapshot.sessions} 个会话 · ${snapshot.messages} 条消息 · ${bytes.length} 字节`
    )
    if (manual) {
      showToast(`已备份 ${snapshot.sessions} 个会话`)
    }
    return true
  } catch (error) {
    useBackup.setState({ error: error instanceof Error ? error.message : String(error) })
    diagError('backup', error, '备份失败')
    return false
  } finally {
    useBackup.setState({ busy: false })
  }
}
