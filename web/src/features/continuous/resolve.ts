/**
 * 「这个会话该用哪种回复方式」的查询口。
 *
 * 积木之间不许直接 import（见 scripts/check-deps.mjs 第 1 条），
 * 而回复方式存在 roles 积木里，所以由装配层（app/compose.ts）把查询函数注进来。
 * 没注入时一律按整段——那就是上游原样，不会因为这块没装好而出错。
 */

export type ReplyMode = 'complete' | 'continuous'

let resolve: (sessionId: string) => ReplyMode = () => 'complete'

export const setReplyModeSource = (source: (sessionId: string) => ReplyMode): void => {
  resolve = source
}

export const replyModeOf = (sessionId: string): ReplyMode => resolve(sessionId)
