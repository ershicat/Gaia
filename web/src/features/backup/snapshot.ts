import { loadSession } from '../../services/chat/db.js'
import {
  EXPORT_FORMAT_VERSION,
  type Manifest,
  type SessionIndexEntry,
} from '../../services/chat/history/format.js'
import { INDEX_PATH, MANIFEST_PATH, sessionPath } from '../../services/chat/history/paths.js'
import { toIndexEntry, toSessionFile } from '../../services/chat/history/toArchive.js'
import { writeArchive } from '../../services/chat/history/zipWriter.js'
import { useChatStore } from '../../services/chat/store.js'
import { BACKUP_MAX_BYTES } from './contract.js'

const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' })

export type Snapshot =
  | { kind: 'ok'; blob: Blob; sessions: number; messages: number }
  /** 正文超过 BACKUP_MAX_BYTES：不再往下做，避免整份 ZIP + base64 把主线程卡死／撑爆内存 */
  | { kind: 'tooLarge'; bytes: number }

/**
 * 生成一份「文字快照」：格式与「导出所有历史对话」完全一致（manifest → 各会话 → index），
 * 但**不写图片原件**（`toSessionFile` 的取图回调一律返回 null），所以体积只有正文那么大，
 * 恢复后附件只剩文件名。这样同一份 ZIP 能被现成的「上传历史文件 / 从备份恢复」直接导入。
 */
export const buildSnapshot = async (): Promise<Snapshot> => {
  const { sessions, sessionCache } = useChatStore.getState()
  const manifest: Manifest = { export_format_version: EXPORT_FORMAT_VERSION }
  const entries = [{ name: MANIFEST_PATH, blob: json(manifest) }]
  const index: SessionIndexEntry[] = []
  let messages = 0
  let bytes = 0
  for (const summary of sessions) {
    // 未打开的会话逐条读取，不把详情都塞进缓存
    const session = Object.hasOwn(sessionCache, summary.id)
      ? sessionCache[summary.id]
      : await loadSession(summary.id)
    if (!session) {
      continue
    }
    const data = toSessionFile({ ...session, ...summary }, () => null)
    const blob = json(data)
    // 边攒边量：超限就停，不把整份历史都读进内存再判断
    bytes += blob.size
    if (bytes > BACKUP_MAX_BYTES) {
      return { kind: 'tooLarge', bytes }
    }
    entries.push({ name: sessionPath(session.id), blob })
    index.push(toIndexEntry(data))
    messages += session.messages.length
  }
  entries.push({ name: INDEX_PATH, blob: json(index) })
  return { kind: 'ok', blob: await writeArchive(entries), sessions: index.length, messages }
}
