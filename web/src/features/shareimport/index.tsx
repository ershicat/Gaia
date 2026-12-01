import { defineBlock, registerBackHandler, registerCommand } from '../../platform/index.js'
import { closeShareImport, openShareImport, useShareImport } from './store.js'
import { ShareImportPage } from './ui/ShareImportPage.js'

/**
 * 分享链接导入积木：把 DeepSeek 的公开分享链接（chat.deepseek.com/share/<id>）
 * 导入成本地一个新会话；勾选「生成角色卡」时顺带把这条会话整理成角色（带档案卡与记忆）。
 * 导入本身只读公开分享接口；只有勾选生成时才调用一次模型。
 */
export const shareimport = defineBlock({
  id: 'shareimport',
  order: -45,
  flags: { shareimport: true, rolepack: true },
  init: () => {
    registerCommand('shareImport.open', openShareImport)
    // 设置页是 70，本页要压过它并先吃掉返回键
    registerBackHandler('shareimport', 72, () => {
      const { open, phase } = useShareImport.getState()
      if (!open) {
        return false
      }
      // 生成角色卡期间不关页：关掉就看不到失败原因与「重试」了
      if (phase === 'generating') {
        return true
      }
      closeShareImport()
      return true
    })
  },
  slots: {
    'app.overlay': [{ id: 'page', order: 44, render: () => <ShareImportPage /> }],
  },
})
