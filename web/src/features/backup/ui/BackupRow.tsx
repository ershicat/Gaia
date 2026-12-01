import { formatSnapshotTime } from '../contract.js'
import { openBackupPage, useBackup } from '../store.js'
import styles from './backup.module.css'

const valueOf = (enabled: boolean, at: number | undefined): string => {
  if (!enabled) {
    return '已关闭'
  }
  return at ? `开 · 最近 ${formatSnapshotTime(at)}` : '开 · 暂无快照'
}

/** 「数据管理」页顶部那一行：显示开关状态与最近一次快照时间，点开详情 */
export const BackupRow = () => {
  const enabled = useBackup((state) => state.enabled)
  const at = useBackup((state) => state.snapshots[0]?.at)

  return (
    <div className={styles.card}>
      <button type="button" className={styles.row} onClick={openBackupPage}>
        <span className={styles.rowLabel}>自动备份</span>
        <span className={styles.rowValue}>{valueOf(enabled, at)}</span>
        <span className={styles.chevron}>›</span>
      </button>
    </div>
  )
}
