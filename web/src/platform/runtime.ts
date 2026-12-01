/**
 * 运行期参数：由宿主积木在启动时写入，上游代码只读。
 * 上游文件不许直接读宿主全局对象，统一从这里取。
 */

let apiOriginOverride: string | null = null
// 本应用默认不发送风控字段；需要时由宿主显式打开（chat-demo 原版默认是 true）
let safetyCheck = false
let currentRoleId = ''

/** 当前角色 id：新建会话时由 store 打戳，过滤器据此归属 */
export const setActiveRoleId = (id: string): void => {
  currentRoleId = id
}

export const activeRoleId = (): string => currentRoleId

/** 宿主下发的接口地址；传 null 表示回到构建期默认值 */
export const setApiOrigin = (origin: string | null): void => {
  apiOriginOverride = origin ? origin.replace(/\/+$/, '') : null
}

/** 取当前接口地址；fallback 是构建期注入的默认值 */
export const apiOrigin = (fallback: string): string => apiOriginOverride ?? fallback

/** 应用版本号：宿主在启动时写入，用于「本次更新」这类按版本只出现一次的内容 */
let version = 'dev'

export const setAppVersion = (value: string): void => {
  if (value.trim()) {
    version = value.trim()
  }
}

export const appVersion = (): string => version

/** 是否随请求发送 safety_check；宿主可关闭风控字段 */
export const setSafetyCheck = (on: boolean): void => {
  safetyCheck = on
}

export const safetyCheckEnabled = (): boolean => safetyCheck

/**
 * 当前接口目标（服务商预设）：协议、地址、路径与能力位。
 * services/api 只认这个结构，不认识"服务商"这个概念；由 features/providers 写入。
 * 为 null 时按构建期默认（DeepSeek 的 Anthropic 兼容接口）走。
 */
export type ApiProtocol = 'anthropic' | 'openai'

/** 鉴权头：Anthropic 系用 x-api-key，OpenAI 系用 Bearer */
export type ApiAuth = 'x-api-key' | 'bearer'

/**
 * 附件怎么发出去，只有三种方式：
 * - files-api：先 POST 上传拿 file_id，请求里只带 id（DeepSeek 的 Files API，唯一支持 Office 文档版面解析的）
 * - inline：把原件 base64 塞进请求体的内容块（各家图片都这么发；Anthropic 原生还能发 PDF）
 * - none：这个服务商没有可用的附件通道
 */
export type AttachmentMode = 'files-api' | 'inline' | 'none'

/** 当前服务商能发什么：决定「+」入口开不开、选中的文件能不能进这一轮 */
export interface AttachmentCapability {
  mode: AttachmentMode
  /** inline 模式下能否直接发 PDF（Anthropic 原生可以，OpenAI 兼容对话接口不行） */
  pdf: boolean
  /** 能否发 Office 文档（doc/docx/ppt/pptx）；只有 Files API 的版面解析认这些 */
  office: boolean
}

export interface ApiTarget {
  /** 显示名，只用于提示文案 */
  name: string
  /** 服务商稳定 id（如 deepseek / openai / custom），供只读判断用；不参与请求 */
  providerId: string
  protocol: ApiProtocol
  /** 例如 https://api.deepseek.com、https://api.openai.com/v1 */
  baseUrl: string
  /** 相对 baseUrl 的聊天路径，例如 /anthropic/v1/messages、/chat/completions */
  chatPath: string
  /** 相对 baseUrl 的模型列表路径，例如 /models */
  modelsPath: string
  auth: ApiAuth
  /** 附件上传路径前缀（仅 DeepSeek Files API）；没有则该服务商不发文件块 */
  filePath?: string
  /** 语音接口前缀（仅 DeepSeek /v1/tools）；没有则该服务商不支持语音 */
  voiceBase?: string
  /** 余额查询路径（仅 DeepSeek /user/balance）；没有则该服务商不支持余额 */
  balancePath?: string
  /** 该服务商可选的模型 id（预设表或运行时拉到的列表），供设置页的模型选择跟随服务商 */
  models?: string[]
  /** 上下文上限（token），供状态栏与压缩阈值参考 */
  contextLimit: number
  /** 是否发送 DeepSeek 专属的服务端工具（deepseek_read_url / deepseek_web_search） */
  serverTools: boolean
  /** 附件通道；缺省按 files-api（老调用方与 DeepSeek 默认路径不变） */
  attachments?: AttachmentCapability
}

let apiTarget: ApiTarget | null = null
const apiTargetListeners = new Set<() => void>()

export const setApiTarget = (target: ApiTarget | null): void => {
  apiTarget = target
  // 只读订阅：状态栏等展示层用它跟随服务商切换重渲染，不参与请求
  for (const listener of apiTargetListeners) {
    listener()
  }
}

/** 订阅接口目标变更；返回取消订阅函数。 */
export const subscribeApiTarget = (listener: () => void): (() => void) => {
  apiTargetListeners.add(listener)
  return () => {
    apiTargetListeners.delete(listener)
  }
}

export const currentApiTarget = (): ApiTarget | null => apiTarget

/**
 * 当前服务商的附件能力。
 * 没有选服务商（纯浏览器或老宿主）按 DeepSeek 默认走 files-api，与其余默认路径保持一致；
 * 选了服务商但没声明 attachments 的，按「有 filePath 才能传」的老规则兜底。
 */
export const currentAttachmentCapability = (): AttachmentCapability => {
  const target = apiTarget
  if (!target) {
    return { mode: 'files-api', pdf: true, office: true }
  }
  if (target.attachments) {
    return target.attachments
  }
  return target.filePath
    ? { mode: 'files-api', pdf: true, office: true }
    : { mode: 'none', pdf: false, office: false }
}

/** 用户名：卡片变量 {{user}} 与"关于用户"段落用 */
/** 统一日志出口：host 积木把它接到原生日志，其余积木只调 log() */
let logger: ((message: string) => void) | null = null

export const setLogger = (fn: (message: string) => void): void => {
  logger = fn
}

export const log = (message: string): void => {
  logger?.(message)
}

/** 数值型运行期参数：宿主可以下发调参项（例如记忆阈值），积木带默认值读取 */
const numbers = new Map<string, number>()

export const setNumberOption = (key: string, value: number): void => {
  if (Number.isFinite(value)) {
    numbers.set(key, value)
  }
}

export const numberOption = (key: string, fallback: number): number => numbers.get(key) ?? fallback

/** 布尔型运行期参数（例如"思考内容自动折叠"），由设置积木写入、上游组件读取 */
const booleans = new Map<string, boolean>()

export const setBooleanOption = (key: string, value: boolean): void => {
  booleans.set(key, value)
}

export const booleanOption = (key: string, fallback: boolean): boolean => booleans.get(key) ?? fallback

/** 文本型运行期参数（例如设置页上显示的当前服务商名），由设置积木写入、其它块读取 */
const texts = new Map<string, string>()

export const setTextOption = (key: string, value: string): void => {
  texts.set(key, value)
}

export const textOption = (key: string, fallback: string): string => texts.get(key) ?? fallback

/**
 * 会话归属（角色域）：新建会话、导入历史时由 roles 积木决定写哪些归属字段。
 * services 层只调 attributeSession()，它自己不知道"角色"这个概念。
 */
export type SessionSource = 'user' | 'import'

export type SessionAttribution = {
  /** 会话属于哪些角色；导入的历史会话归到系统自带角色 */
  roleIds?: string[]
  /** true 表示该会话不注入角色提示词（导入的历史会话保持原样） */
  noPersona?: boolean
}

let attributor: ((source: SessionSource) => SessionAttribution) | null = null

export const registerSessionAttributor = (
  fn: (source: SessionSource) => SessionAttribution
): void => {
  attributor = fn
}

export const attributeSession = (source: SessionSource): SessionAttribution =>
  attributor?.(source) ?? {}
