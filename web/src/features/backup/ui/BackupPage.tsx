import { useRef } from 'react'
import { ImportConfirm, useHistoryImport } from '../../../components/settings/SettingsDialog.js'
import { useTranslate } from '../../../i18n/index.js'
import { useChatStore } from '../../../services/chat/store.js'
import { BACKUP_DIR_LABEL, BACKUP_KEEP, formatBytes, formatSnapshotTime } from '../contract.js'
import { closeBackupPage, runBackup, setBackupEnabled, useBackup } from '../store.js'
import styles from './backup.module.css'

/** 整屏页：自动备份开关、立即备份、最近快照、从备份恢复 */
export const BackupPage = () => {
  const t = useTranslate()
  const open = useBackup((state) => state.open)
  const enabled = useBackup((state) => state.enabled)
  const busy = useBackup((state) => state.busy)
  const snapshots = useBackup((state) => state.snapshots)
  const error = useBackup((state) => state.error)
  const replacing = useChatStore((state) => state.importingHistory)
  const fileRef = useRef<HTMLInputElement>(null)
  const historyImport = useHistoryImport()

  if (!open) {
    return null
  }

  const imported = historyImport.status
  const importedText = imported ? t(imported.key, imported.params) : ''

  return (
    <>
      <div className={styles.overlay}>
        <div className={styles.header}>
          <button type="button" className={styles.back} aria-label="返回" onClick={closeBackupPage}>
            ‹
          </button>
          <div className={styles.title}>自动备份</div>
        </div>
        <div className={styles.body}>
          <div className={styles.card} style={{ marginTop: 16 }}>
            <label className={styles.switchRow}>
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setBackupEnabled(event.target.checked)}
              />
              <span>自动备份</span>
            </label>
          </div>
          <div className={styles.tip}>
            开启后，App 启动后约 1 分钟检查一次（开着一整天时每 30 分钟再查一次）：
            距上次快照满 30 分钟、并且数据有变化，才写一份新的到「{BACKUP_DIR_LABEL}」。
            只存对话正文与思考，不含图片/文件原件；最多保留 {BACKUP_KEEP} 份，旧的自动删掉。
          </div>

          <div className={styles.card} style={{ marginTop: 16 }}>
            <button
              type="button"
              className={styles.row}
              disabled={busy || replacing}
              onClick={() => void runBackup(true)}
            >
              <span className={styles.rowLabel}>{busy ? '正在备份…' : '立即备份'}</span>
              <span className={styles.chevron}>›</span>
            </button>
          </div>

          <div className={styles.sectionLabel}>最近快照</div>
          <div className={styles.card}>
            {snapshots.length === 0 ? (
              <div className={styles.empty}>还没有快照；点上面的「立即备份」可以先存一份。</div>
            ) : (
              snapshots.map((item) => (
                <div key={item.name} className={styles.row}>
                  <span className={styles.rowLabel}>{formatSnapshotTime(item.at)}</span>
                  <span className={styles.rowValue}>
                    {item.sessions} 个会话 · {formatBytes(item.bytes)}
                  </span>
                </div>
              ))
            )}
          </div>

          <div className={styles.card} style={{ marginTop: 16 }}>
            <button
              type="button"
              className={styles.row}
              disabled={busy || replacing}
              onClick={() => fileRef.current?.click()}
            >
              <span className={styles.rowLabel}>从备份恢复</span>
              <span className={styles.chevron}>›</span>
            </button>
          </div>
          <div className={styles.tip}>
            选「{BACKUP_DIR_LABEL}」里以「gaia自动备份-」开头的 ZIP。恢复会覆盖当前全部对话与附件，
            与「上传历史文件」是同一条路（备份里不含图片原件，恢复后附件只显示文件名）。
          </div>

          {importedText ? <div className={styles.tip}>{importedText}</div> : null}
          {error ? <div className={styles.error}>备份失败：{error}</div> : null}

          <input
            ref={fileRef}
            type="file"
            accept=".zip,application/zip"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                historyImport.select(file)
              }
            }}
          />
        </div>
      </div>
      {historyImport.file ? <ImportConfirm historyImport={historyImport} /> : null}
    </>
  )
}
