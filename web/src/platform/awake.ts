/**
 * 后台输出（L0 契约）。
 *
 * 生成期间要让原生帮着保活：安卓 WebView 切走或黑屏后，进程会被系统冻结、CPU 会休眠，
 * 流式响应就断在半路。具体实现（前台服务 + 唤醒锁）由 host 积木注册，
 * 业务层只调 beginGenerating() / endGenerating()，两边不互相 import。
 */
export type KeepAliveHandler = (on: boolean) => void

let handler: KeepAliveHandler | null = null
/** 可能同时有多路生成（两个会话各开一条），按计数算，最后一路结束才收掉 */
let active = 0

export const registerKeepAlive = (fn: KeepAliveHandler): void => {
  handler = fn
}

/** 开始一路生成；第一次调用时通知原生开始保活 */
export const beginGenerating = (): void => {
  active += 1
  if (active === 1) {
    handler?.(true)
  }
}

/** 结束一路生成；最后一路结束时通知原生收掉保活 */
export const endGenerating = (): void => {
  if (active === 0) {
    return
  }
  active -= 1
  if (active === 0) {
    handler?.(false)
  }
}

export const isGenerating = (): boolean => active > 0
