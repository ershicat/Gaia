/**
 * 模型级上下文上限表。
 *
 * 为什么要有这张表：`registry.ts` 里每个服务商只有一个 `contextLimit`，
 * 同一家不同模型的上限差别很大（同一家 128k / 200k / 1M 都常见），
 * 一律按服务商取数会让"上下文 %"和"该不该压缩"都算错。
 *
 * 规矩（照 registry.ts 第 1 条）：
 * - **只写核对过官方文档的数字**，没核对的不填，自动回退服务商级；
 * - 匹配用前缀正则，命中即返回；服务商未收录 → 用 provider.contextLimit；
 * - 结果永远 ≥ MIN_CONTEXT_LIMIT（防除零）。
 */

export interface ContextLimitRule {
  /** 模型 id 前缀/正则（不区分大小写） */
  match: RegExp
  /** 上下文上限（token） */
  limit: number
  /** 核对日期，方便下次复核 */
  verified: string
}

const GLOBAL_FALLBACK = 1048576
export const MIN_CONTEXT_LIMIT = 8192

export const MODEL_CONTEXT_LIMITS: Record<string, ContextLimitRule[]> = {
  deepseek: [{ match: /^deepseek/i, limit: 1048576, verified: '2026-11-25' }],
  anthropic: [{ match: /^claude/i, limit: 200000, verified: '2026-11-25' }],
  gemini: [{ match: /^gemini/i, limit: 1000000, verified: '2026-11-25' }],
  openai: [
    { match: /^o[13]/i, limit: 200000, verified: '2026-11-25' },
    { match: /^gpt-/i, limit: 128000, verified: '2026-11-25' },
  ],
}

/**
 * 三级回退：模型精确 → 服务商 → 全局兜底。
 * `providerLimit` 由调用方传入（registry 里那个数），没有就退回 1M。
 */
export const contextLimitFor = (
  providerId: string,
  model: string,
  providerLimit: number
): number => {
  const name = (model ?? '').trim()
  if (name) {
    for (const rule of MODEL_CONTEXT_LIMITS[providerId] ?? []) {
      if (rule.match.test(name)) {
        return Math.max(MIN_CONTEXT_LIMIT, rule.limit)
      }
    }
  }
  const fallback = providerLimit > 0 ? providerLimit : GLOBAL_FALLBACK
  return Math.max(MIN_CONTEXT_LIMIT, fallback)
}
