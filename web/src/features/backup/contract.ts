/** 自动备份：只存文字与思考（不含附件原件），固定落在「下载/Gaia」 */

export const BACKUP_PREFIX = 'gaia自动备份-'
/** 只保留最近几份快照 */
export const BACKUP_KEEP = 3
/** 两次快照之间至少间隔 30 分钟 */
export const BACKUP_THROTTLE_MS = 30 * 60 * 1000
/**
 * 单份快照的体积上限。
 * 快照要整份 base64 后过一次 JS→原生桥，原生在 UI 线程 Base64.decode 再写盘：
 * 十几 MB 的正文就能把主线程卡住好几秒，同时 JS 字符串 + Java UTF-16 副本 + 解码后的
 * 字节数组会成倍占内存，低内存机型上会直接被系统杀掉（1.8.18 用户反馈的「打字卡住→闪退」）。
 * 超过上限就不再生成，聊天本身不受影响。
 */
export const BACKUP_MAX_BYTES = 8 * 1024 * 1024
/** 启动后延迟 1 分钟再检查，避免和首屏抢 IO */
export const BACKUP_FIRST_DELAY_MS = 60 * 1000
/** App 一直开着时，每 30 分钟再检查一次（同样只有变更才写） */
export const BACKUP_INTERVAL_MS = 30 * 60 * 1000
/** 落盘目录（相对「下载」）；原生把文件写在这里 */
export const BACKUP_DIR_LABEL = '下载/Gaia'

const STORAGE_KEY = 'gaia:auto-backup'

export type SnapshotMeta = {
  name: string
  /** 写入时间（毫秒） */
  at: number
  bytes: number
  sessions: number
}

export type BackupStored = {
  enabled: boolean
  snapshots: SnapshotMeta[]
  /** 上次快照时的数据指纹；相同就不重复写 */
  fingerprint: string
  /**
   * 上次因为「正文超过上限」跳过时的指纹与体量。
   *
   * 不记下来的话每次启动 60 秒后都会把整份正文重新拼一遍（实测大体积用户会一路扫到 14.7 MB
   * 才停），这在低内存机上本身就是一次崩溃风险——2026-11-29 用户「启动一分多钟就退出」
   * 就是这么一轮一轮重试的。指纹没变就别再扫。
   */
  tooLarge?: { fingerprint: string; bytes: number; at: number }
}

export const EMPTY_STORED: BackupStored = { enabled: true, snapshots: [], fingerprint: '' }

/** 读本地记录；坏了就当没存过（开关默认开） */
export const readStored = (): BackupStored => {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (!raw) {
      return EMPTY_STORED
    }
    const parsed = JSON.parse(raw) as Partial<BackupStored> | null
    const tooLarge = parsed?.tooLarge
    return {
      enabled: parsed?.enabled !== false,
      snapshots: Array.isArray(parsed?.snapshots) ? parsed.snapshots : [],
      fingerprint: typeof parsed?.fingerprint === 'string' ? parsed.fingerprint : '',
      tooLarge:
        tooLarge && typeof tooLarge.fingerprint === 'string' && typeof tooLarge.bytes === 'number'
          ? {
              fingerprint: tooLarge.fingerprint,
              bytes: tooLarge.bytes,
              at: typeof tooLarge.at === 'number' ? tooLarge.at : 0,
            }
          : undefined,
    }
  } catch {
    return EMPTY_STORED
  }
}

export const writeStored = (value: BackupStored): void => {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(value))
  } catch {
    // 存不进去不影响快照本身，下次当作没记录
  }
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** 文件名带时间戳（精确到秒，避免同一分钟内两次备份撞名）：gaia自动备份-20261126-203045.zip */
export const snapshotName = (date: Date): string =>
  `${BACKUP_PREFIX}${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.zip`

export const formatSnapshotTime = (at: number): string => {
  const date = new Date(at)
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
