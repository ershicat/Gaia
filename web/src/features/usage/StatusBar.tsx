import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { chat, currentApiTarget, subscribeApiTarget } from '../../platform/index.js'
import { useSettings } from '../../services/settings.js'
import { formatPercent, formatTokens, lastUsage } from './compute.js'
import { estimateCost, formatCost } from './pricing.js'
import styles from './usage.module.css'

/**
 * 底部状态栏：本轮 token · 本轮估算费用（仅 DeepSeek 官方）· 缓存命中率 · 上下文占用。
 * 数据只从平台的只读句柄拿，不碰会话 store。
 */
export const StatusBar = ({ sessionId, streaming }: { sessionId: string; streaming: boolean }) => {
  const [stats, setStats] = useState(() => lastUsage(chat().getMessages(sessionId)))
  const showCost = useSettings((state) => state.showRoundCost)
  // 服务商切换不会触发会话 store 更新；订阅接口目标，金额段才能立刻跟着出现/消失
  const target = useSyncExternalStore(subscribeApiTarget, currentApiTarget)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    const read = (): void => setStats(lastUsage(chat().getMessages(sessionId)))
    read()
    if (timer.current) {
      clearInterval(timer.current)
      timer.current = null
    }
    if (streaming) {
      // 流式期间用量每秒刷新一次，避免跟着每个增量重渲染
      timer.current = setInterval(read, 1000)
    }
    return () => {
      if (timer.current) {
        clearInterval(timer.current)
        timer.current = null
      }
    }
  }, [sessionId, streaming])

  const hasUsage = stats.inputTokens + stats.outputTokens > 0
  const showAmount = showCost && hasUsage && target?.providerId === 'deepseek'

  const parts = [
    `${formatTokens(stats.inputTokens + stats.outputTokens)} tok`,
    ...(showAmount ? [formatCost(estimateCost(stats))] : []),
    `缓存命中 ${formatPercent(stats.cacheRate)}`,
    `上下文 ${formatPercent(stats.contextRate)}`,
  ]
  if (streaming) {
    parts.unshift('生成中')
  }

  return (
    <div className={styles.bar} role="status" aria-live="off">
      {parts.map((part, index) => (
        <span key={`${index}-${part}`} className={styles.part}>
          {part}
        </span>
      ))}
    </div>
  )
}
