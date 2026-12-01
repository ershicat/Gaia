import type { UsageStats } from './compute.js'

/**
 * DeepSeek 官方单价（元 / 百万 token）。
 *
 * 口径与功能库 §5 的实测费用一致：缓存命中 0.02、未命中 1、输出 4。
 * 官方调价时只改这一处；不把它做成设置项，避免界面上出现「价格表」。
 */
export const DEEPSEEK_PRICE = {
  cacheHit: 0.02,
  cacheMiss: 1,
  output: 4,
} as const

/**
 * 本轮估算费用。
 * inputTokens 已含缓存读与缓存写；未命中 = 总输入 − 命中（缓存写按未命中价计）。
 * 只用于状态栏展示，不是账单，保留 `≈` 语义。
 */
export const estimateCost = (stats: UsageStats): number => {
  const hit = stats.cacheReadTokens
  const miss = Math.max(0, stats.inputTokens - hit)
  return (
    (hit * DEEPSEEK_PRICE.cacheHit +
      miss * DEEPSEEK_PRICE.cacheMiss +
      stats.outputTokens * DEEPSEEK_PRICE.output) /
    1_000_000
  )
}

/** 四位小数；小于 0.0001 元时给下限，避免一串 0.0000 看不出差别。 */
export const formatCost = (value: number): string => {
  if (value > 0 && value < 0.0001) {
    return '<¥0.0001'
  }
  return `≈¥${value.toFixed(4)}`
}
