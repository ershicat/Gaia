/**
 * 长期记忆的文件式存储。
 *
 * 一个记忆 = 一个 Markdown 文件（磁盘上就存在 IndexedDB 里）：
 *   /profile.md       用户是谁
 *   /preferences.md   希望 AI 怎么回答
 *   /topics/*.md      按领域的事实
 *   /areas/*.md       进行中的事
 *   /people/*.md      重要的人
 *
 * 文件正文一行一条事实；标题/描述/别名放在 meta 里，供清单展示与注入。
 */
export interface MemoryFile {
  /** 以 / 开头的路径，角色内唯一（不跨角色唯一） */
  path: string
  /** 界面上显示的名字 */
  title: string
  /** 一句话说明，用于清单与召回 */
  description: string
  aliases: string[]
  /** 正文：一行一条事实，不带 frontmatter */
  content: string
  updatedAt: number
  /**
   * 归属角色。undefined = 全局（对所有角色可见），只有 /profile.md 与 /preferences.md 用它：
   * 「用户是谁」「希望怎么回答」对哪个角色都成立，重复记 N 份没有意义。
   * 其余记忆一律带具体角色，避免一个角色聊出来的事串到另一个角色。
   */
  roleId?: string
}

export const PROFILE_PATH = '/profile.md'
export const PREFERENCES_PATH = '/preferences.md'

/** 全局文件（不按角色隔离） */
export const isGlobalPath = (path: string): boolean =>
  path === PROFILE_PATH || path === PREFERENCES_PATH

/**
 * 存储主键：角色 + 路径。
 * 不能只按 path 做主键 —— 两个角色都会写 /topics/food.md，单靠 path 会互相覆盖。
 */
export const storeKey = (roleId: string | undefined, path: string): string =>
  `${roleId ?? ''}\u0000${path}`

// 单独的库：摘要在 gaia.memory，长期记忆文件在这里，避免两个模块共用同一个库导致建表冲突
const DB_NAME = 'gaia.memory.files'
/** v2：加入按角色隔离的主键。旧的 files 表原样保留，只作为一次性迁移的来源 */
const DB_VERSION = 2
const STORE_FILES = 'files'
const STORE_SCOPED = 'scoped'
const STORE_META = 'meta'
/** 迁移完成标记，避免每次启动都重跑 */
const MIGRATED_KEY = 'roleScopeMigratedV2'

let opening: Promise<IDBDatabase> | null = null

const openDb = (): Promise<IDBDatabase> => {
  if (opening) {
    return opening
  }
  opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_FILES)) {
        db.createObjectStore(STORE_FILES, { keyPath: 'path' })
      }
      if (!db.objectStoreNames.contains(STORE_SCOPED)) {
        db.createObjectStore(STORE_SCOPED, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('open gaia.memory failed'))
  })
  return opening
}

const run = async <T>(
  store: string,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>
): Promise<T> => {
  const db = await openDb()
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(store, mode)
    const request = fn(transaction.objectStore(store))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('gaia.memory request failed'))
  })
}

interface StoredFile extends MemoryFile {
  key: string
}

export const loadMemoryFiles = async (): Promise<MemoryFile[]> =>
  (await run<StoredFile[]>(STORE_SCOPED, 'readonly', (s) => s.getAll()))
    .map(({ key: _key, ...file }) => file)
    .sort((a, b) => a.path.localeCompare(b.path))

export const saveMemoryFile = async (file: MemoryFile): Promise<void> => {
  await run<IDBValidKey>(STORE_SCOPED, 'readwrite', (s) =>
    s.put({ ...file, key: storeKey(file.roleId, file.path) })
  )
}

export const deleteMemoryFile = async (roleId: string | undefined, path: string): Promise<void> => {
  await run<undefined>(STORE_SCOPED, 'readwrite', (s) => s.delete(storeKey(roleId, path)))
}

/**
 * 一次性迁移：把旧的「无角色」记忆文件搬到新表。
 *   /profile.md 与 /preferences.md → 保持全局
 *   其余（含 /archive/*、/topics/*、/areas/*、/people/*）→ 归给 legacyRoleId
 * 旧表不动，迁移失败也不丢数据；迁移完打标记，下次直接跳过。
 */
export const migrateLegacyMemoryFiles = async (legacyRoleId: string): Promise<number> => {
  const done = await run<boolean | undefined>(STORE_META, 'readonly', (s) => s.get(MIGRATED_KEY))
  if (done) {
    return 0
  }
  const legacy = await run<MemoryFile[]>(STORE_FILES, 'readonly', (s) => s.getAll())
  let moved = 0
  for (const file of legacy) {
    const roleId = isGlobalPath(file.path) ? undefined : legacyRoleId
    await run<IDBValidKey>(STORE_SCOPED, 'readwrite', (s) =>
      s.put({ ...file, roleId, key: storeKey(roleId, file.path) })
    )
    moved += 1
  }
  await run<IDBValidKey>(STORE_META, 'readwrite', (s) => s.put(true, MIGRATED_KEY))
  return moved
}

/** 每个会话已整理到第几条消息；下次只整理它之后的新内容 */
export const loadWatermarks = async (): Promise<Record<string, number>> =>
  (await run<Record<string, number> | undefined>(STORE_META, 'readonly', (s) =>
    s.get('watermarks')
  )) ?? {}

export const saveWatermarks = async (watermarks: Record<string, number>): Promise<void> => {
  await run<IDBValidKey>(STORE_META, 'readwrite', (s) => s.put(watermarks, 'watermarks'))
}

export const loadLastRun = async (): Promise<Record<string, number>> =>
  (await run<Record<string, number> | undefined>(STORE_META, 'readonly', (s) => s.get('lastRun'))) ??
  {}

export const saveLastRun = async (lastRun: Record<string, number>): Promise<void> => {
  await run<IDBValidKey>(STORE_META, 'readwrite', (s) => s.put(lastRun, 'lastRun'))
}

/** 路径规范化：保证以 / 开头、以 .md 结尾，防止越界写 */
export const normalizePath = (raw: string): string => {
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  const withoutDot = trimmed.split('/').filter((part) => part && part !== '.' && part !== '..')
  if (withoutDot.length === 0) {
    return ''
  }
  const joined = withoutDot.join('/')
  return `/${joined.endsWith('.md') ? joined : `${joined}.md`}`
}

export const pathTitle = (path: string): string =>
  (path.split('/').pop() ?? path).replace(/\.md$/, '')
