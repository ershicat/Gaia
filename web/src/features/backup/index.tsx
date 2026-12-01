import { defineBlock, registerBackHandler, registerCommand } from '../../platform/index.js'
import { closeBackupPage, initBackup, openBackupPage, useBackup } from './store.js'
import { BackupPage } from './ui/BackupPage.js'
import { BackupRow } from './ui/BackupRow.js'

/**
 * 自动备份积木：把「文字快照」定期写到「下载/Gaia」，手机系统清掉应用数据后还能从备份恢复。
 * 只存对话正文与思考（不含附件原件），常驻最多 3 份；开关默认开。
 */
export const backup = defineBlock({
  id: 'backup',
  order: -58,
  flags: { backup: true },
  init: () => {
    initBackup()
    registerCommand('backup.open', openBackupPage)
    // 设置页是 70、分享导入页是 72：本页压过设置页
    registerBackHandler('backup', 74, () => {
      if (!useBackup.getState().open) {
        return false
      }
      closeBackupPage()
      return true
    })
  },
  slots: {
    'settings.data.row': [{ id: 'row', order: 0, render: () => <BackupRow /> }],
    'app.overlay': [{ id: 'page', order: 42, render: () => <BackupPage /> }],
  },
})
