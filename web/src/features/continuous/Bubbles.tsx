import { useLayoutEffect, useMemo, useRef } from 'react'
import { Markdown } from '../../components/markdown/Markdown.js'
import type { SlotPayloads } from '../../platform/index.js'
import { replyModeOf } from './resolve.js'
import { segmentReply } from './segment.js'
import styles from './continuous.module.css'

/**
 * 助手正文：整段模式与上游完全一致（一个 Markdown），
 * 连续消息模式切成多条气泡；每条气泡自己带 `data-bubble="ai"`，复用主题商城的气泡样式。
 */
export const ContinuousBody = ({
  message,
  sessionId,
  markdown,
  streaming,
  sources,
}: SlotPayloads['message.body']) => {
  const mode = replyModeOf(sessionId)
  const segments = useMemo(
    () => (mode === 'continuous' ? segmentReply(markdown) : [markdown]),
    [mode, markdown]
  )
  const stackRef = useRef<HTMLDivElement>(null)

  /**
   * 分流时把上游那颗外层气泡摘成透明：外层 `.bubbleArea` 带着 `data-bubble="ai"`，
   * 主题会把**它**画成一颗气泡，留着就等于"一堆气泡套在一个大泡泡里"。
   * 只对本积木挂上的标记生效，其它消息不受影响；切回整段时自动还原。
   */
  useLayoutEffect(() => {
    const host = stackRef.current?.parentElement
    if (!host) {
      return
    }
    if (mode !== 'continuous' || segments.length <= 1) {
      host.removeAttribute('data-continuous-host')
      return
    }
    host.setAttribute('data-continuous-host', '')
    return () => host.removeAttribute('data-continuous-host')
  }, [mode, segments.length])

  if (!markdown.trim()) {
    return null
  }

  if (mode !== 'continuous' || segments.length <= 1) {
    return (
      <Markdown
        className="ds-assistant-message-main-content"
        content={markdown}
        loading={streaming}
        cacheKey={message.id}
        disableLink={false}
        sources={sources}
      />
    )
  }

  return (
    <div ref={stackRef} className={styles.stack}>
      {segments.map((text, index) => (
        <div key={index} className={styles.bubble} data-bubble="ai">
          <Markdown
            className="ds-assistant-message-main-content"
            content={text}
            loading={streaming && index === segments.length - 1}
            cacheKey={`${message.id}#${index}`}
            disableLink={false}
            sources={sources}
          />
        </div>
      ))}
    </div>
  )
}
