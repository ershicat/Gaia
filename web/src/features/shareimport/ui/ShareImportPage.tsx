import { useEffect, useState } from 'react'
import { isEnabled } from '../../../platform/index.js'
import {
  closeShareImport,
  retryRolePack,
  submitShareLink,
  useShareImport,
} from '../store.js'
import styles from './shareimport.module.css'

/** 整屏页：粘链接 →（可选）顺手生成角色卡。失败原因直接写在页面上，加载中禁用输入 */
export const ShareImportPage = () => {
  const open = useShareImport((state) => state.open)
  const phase = useShareImport((state) => state.phase)
  const error = useShareImport((state) => state.error)
  const pending = useShareImport((state) => state.pending)
  const [draft, setDraft] = useState('')
  const [withRoleCard, setWithRoleCard] = useState(false)
  const loading = phase === 'loading'
  const generating = phase === 'generating'
  const busy = loading || generating

  // 每次重新打开都是干净的输入框，避免上次失败的链接留在里面
  useEffect(() => {
    if (open) {
      setDraft('')
      setWithRoleCard(false)
    }
  }, [open])

  if (!open) {
    return null
  }

  const canRetry = phase === 'error' && pending !== null

  return (
    <div className={styles.overlay}>
      <div className={styles.header}>
        <button
          type="button"
          className={styles.back}
          aria-label="返回"
          onClick={closeShareImport}
          disabled={generating}
        >
          ‹
        </button>
        <div className={styles.title}>导入分享链接</div>
      </div>
      <div className={styles.body}>
        <div className={styles.block} style={{ marginTop: 16 }}>
          <input
            className={styles.input}
            value={draft}
            placeholder="https://chat.deepseek.com/share/…"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !busy) {
                void submitShareLink(draft, { withRoleCard })
              }
            }}
          />
        </div>

        {isEnabled('rolepack') ? (
          <label className={styles.checkRow}>
            <input
              type="checkbox"
              checked={withRoleCard}
              disabled={busy}
              onChange={(event) => setWithRoleCard(event.target.checked)}
            />
            <span>
              导入后自动生成角色卡（带档案卡与记忆）
              <em className={styles.checkHint}>长会话会花几分到几毛钱；生成的是初稿，硬设定请自己核一遍</em>
            </span>
          </label>
        ) : null}

        <div className={styles.card} style={{ marginTop: 12 }}>
          <button
            type="button"
            className={styles.row}
            disabled={busy}
            onClick={() => void submitShareLink(draft, { withRoleCard })}
          >
            <span className={styles.rowLabel}>
              {loading ? '正在读取分享…' : generating ? '正在生成角色卡…' : '导入'}
            </span>
            <span className={styles.chevron}>›</span>
          </button>
        </div>

        {generating ? (
          <div className={styles.tip}>
            正在整理这条会话的角色、档案卡与记忆；大素材可能要一两分钟。完成后会自动开好该角色的新会话。
          </div>
        ) : null}

        {phase === 'error' && error ? <div className={styles.error}>{error}</div> : null}

        {canRetry ? (
          <div className={styles.card} style={{ marginTop: 12 }}>
            <button type="button" className={styles.row} onClick={() => void retryRolePack()}>
              <span className={styles.rowLabel}>重试生成角色卡</span>
              <span className={styles.chevron}>›</span>
            </button>
          </div>
        ) : null}

        <div className={styles.tip}>
          只导入文字与思考；原对话里的图片、文件不会带过来（会在那条消息里留一行提示）。
          导入的会话不绑定角色，可以直接接着聊。
        </div>
        <div className={styles.tip}>
          链接在 DeepSeek 里点「分享」生成，形如 https://chat.deepseek.com/share/…
        </div>
      </div>
    </div>
  )
}
