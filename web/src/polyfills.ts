/**
 * 老机型兼容层：必须排在所有业务 import 之前，晚于它就来不及了。
 *
 * 底线是 Android 7.0 自带 WebView（Chromium 51）——包自己的 minSdk 是 24，
 * 这是"能装上就一定开得起来"的最低内核，2016–2019 年的机器常年不更新 WebView。
 * 缺了它们的后果不是"少个功能"：首屏渲染里就会抛 TypeError，整页白屏，
 * 连诊断日志都导不出来。现场两种：`SyntaxError: Unexpected token ?`
 * （语法层，靠 rspack 的编译靶子解决）与 `Intl.DisplayNames is not a constructor`
 * （运行时 API，靠本文件与调用点兜底）。
 */

/** 往原型上补一个方法；已存在（新机器）就什么都不做，保持原生实现。 */
const define = (target: object, name: string, value: unknown): void => {
  if (typeof (target as Record<string, unknown>)[name] !== 'function') {
    Object.defineProperty(target, name, { value, writable: true, configurable: true })
  }
}

// Chromium 93：会话缓存查表、i18n 词典查表都在首屏就被调用
if (typeof Object.hasOwn !== 'function') {
  define(Object, 'hasOwn', (object: unknown, key: PropertyKey): boolean =>
    Object.prototype.hasOwnProperty.call(object, key)
  )
}

// Chromium 92：消息列表、回复区都用 arr.at(-1) 取最后一项
define(Array.prototype, 'at', function at(this: unknown[], index: number): unknown {
  const length = this.length
  let value = Math.trunc(index) || 0
  if (value < 0) {
    value += length
  }
  return value < 0 || value >= length ? undefined : this[value]
})

// Chromium 110：导入历史按 id 排序、发送前倒序遍历上下文，缺了必崩
define(Array.prototype, 'toSorted', function toSorted<T>(
  this: T[],
  compare?: (a: T, b: T) => number
): T[] {
  return [...this].sort(compare)
})

define(Array.prototype, 'toReversed', function toReversed<T>(this: T[]): T[] {
  return [...this].reverse()
})

// Chromium 100：发送前的中断检查
if (typeof AbortSignal !== 'undefined') {
  define(AbortSignal.prototype, 'throwIfAborted', function throwIfAborted(this: AbortSignal): void {
    if (this.aborted) {
      throw new DOMException('This operation was aborted', 'AbortError')
    }
  })
}

// ── 对象（Chromium 54 / 73）──────────────────────────────────────────────
// 请求装配、角色、记忆、诊断到处在用；少了就是首屏 TypeError

if (typeof Object.entries !== 'function') {
  define(Object, 'entries', (target: Record<string, unknown>): [string, unknown][] =>
    Object.keys(target).map((key) => [key, target[key]])
  )
}

if (typeof Object.values !== 'function') {
  define(Object, 'values', (target: Record<string, unknown>): unknown[] =>
    Object.keys(target).map((key) => target[key])
  )
}

if (typeof Object.fromEntries !== 'function') {
  define(Object, 'fromEntries', (entries: Iterable<readonly [PropertyKey, unknown]>) => {
    const result: Record<string, unknown> = {}
    for (const [key, value] of entries) {
      result[String(key)] = value
    }
    return result
  })
}

// ── 数组（Chromium 69）──────────────────────────────────────────────────
// 历史导入、Markdown 解析、附件清单都在用

define(Array.prototype, 'flat', function flat(this: unknown[], depth = 1): unknown[] {
  const result: unknown[] = []
  const remaining = depth === Infinity ? Number.MAX_SAFE_INTEGER : Math.floor(depth)
  const walk = (items: unknown[], level: number): void => {
    for (const item of items) {
      if (Array.isArray(item) && level > 0) {
        walk(item, level - 1)
        continue
      }
      result.push(item)
    }
  }
  walk(this, remaining)
  return result
})

define(Array.prototype, 'flatMap', function flatMap<T, U>(
  this: T[],
  mapper: (value: T, index: number, array: T[]) => U | readonly U[]
): U[] {
  const result: U[] = []
  this.forEach((value, index, array) => {
    const mapped = mapper(value, index, array)
    if (Array.isArray(mapped)) {
      result.push(...(mapped as U[]))
      return
    }
    result.push(mapped as U)
  })
  return result
})

// ── 字符串（Chromium 57 / 66 / 73 / 85 / 92）──────────────────────────────

define(String.prototype, 'padStart', function padStart(
  this: string,
  length: number,
  fill = ' '
): string {
  const target = Math.trunc(length) || 0
  if (this.length >= target || fill === '') {
    return this
  }
  let padding = ''
  while (padding.length < target - this.length) {
    padding += fill
  }
  return padding.slice(0, target - this.length) + this
})

define(String.prototype, 'padEnd', function padEnd(
  this: string,
  length: number,
  fill = ' '
): string {
  const target = Math.trunc(length) || 0
  if (this.length >= target || fill === '') {
    return this
  }
  let padding = ''
  while (padding.length < target - this.length) {
    padding += fill
  }
  return this + padding.slice(0, target - this.length)
})

define(String.prototype, 'trimStart', function trimStart(this: string): string {
  return this.replace(/^[\s\uFEFF\xA0]+/, '')
})

define(String.prototype, 'trimEnd', function trimEnd(this: string): string {
  return this.replace(/[\s\uFEFF\xA0]+$/, '')
})

// 注意：这里返回数组而不是原生 IterableIterator；for…of / 展开 / Array.from 都能用，
// 只有手动调 .next() 的写法不支持（发布包里没有这种用法）
define(String.prototype, 'matchAll', function matchAll(
  this: string,
  pattern: string | RegExp
): RegExpMatchArray[] {
  const source = typeof pattern === 'string' ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern.source
  const flags = typeof pattern === 'string' ? 'g' : 'g' + pattern.flags.replace('g', '')
  const regexp = new RegExp(source, flags)
  const matches: RegExpMatchArray[] = []
  let match = regexp.exec(this)
  while (match !== null) {
    matches.push(match)
    if (match[0] === '') {
      regexp.lastIndex += 1
    }
    match = regexp.exec(this)
  }
  return matches
})

define(String.prototype, 'replaceAll', function replaceAll(
  this: string,
  search: string | RegExp,
  replacement: string
): string {
  if (typeof search !== 'string') {
    return this.replace(search, replacement)
  }
  return this.split(search).join(replacement)
})

define(String.prototype, 'at', function at(this: string, index: number): string | undefined {
  const length = this.length
  let value = Math.trunc(index) || 0
  if (value < 0) {
    value += length
  }
  return value < 0 || value >= length ? undefined : this.charAt(value)
})

// ── Promise（Chromium 63 / 76）───────────────────────────────────────────
// streamReply 的收尾、附件落盘、备份轮换都挂在 finally / allSettled 上

define(Promise.prototype, 'finally', function promiseFinally(
  this: Promise<unknown>,
  onFinally?: (() => void) | null
): Promise<unknown> {
  const run = (): void => {
    if (typeof onFinally === 'function') {
      onFinally()
    }
  }
  return this.then(
    (value) => {
      run()
      return value
    },
    (reason: unknown) => {
      run()
      throw reason
    }
  )
})

if (typeof Promise.allSettled !== 'function') {
  define(Promise, 'allSettled', (iterable: Iterable<unknown>) =>
    Promise.all(
      Array.from(iterable).map((item) =>
        Promise.resolve(item).then(
          (value) => ({ status: 'fulfilled', value }),
          (reason: unknown) => ({ status: 'rejected', reason })
        )
      )
    )
  )
}

// Chromium 63：swc 把 for await 降级后要用这个符号
if (typeof Symbol === 'function' && typeof Symbol.asyncIterator === 'undefined') {
  Object.defineProperty(Symbol, 'asyncIterator', {
    value: Symbol('Symbol.asyncIterator'),
    writable: true,
    configurable: true,
  })
}

// ── 全局（Chromium 71）───────────────────────────────────────────────────

const scope = window as unknown as Record<string, unknown>

if (typeof scope.globalThis === 'undefined') {
  scope.globalThis = scope
}

if (typeof scope.queueMicrotask !== 'function') {
  scope.queueMicrotask = (callback: () => void): void => {
    void Promise.resolve().then(callback)
  }
}

// ── 深拷贝（Chromium 98）────────────────────────────────────────────────
// 图表（mermaid）与部分状态快照在用；没有它就是渲染图表时抛 TypeError

if (typeof scope.structuredClone !== 'function') {
  const cloneValue = (value: unknown, seen: Map<object, unknown>): unknown => {
    if (value === null || typeof value !== 'object') {
      return value
    }
    const source = value as object
    if (seen.has(source)) {
      return seen.get(source)
    }
    if (value instanceof Date) {
      return new Date(value.getTime())
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags)
    }
    if (value instanceof ArrayBuffer) {
      return value.slice(0)
    }
    if (ArrayBuffer.isView(value)) {
      const view = value as ArrayBufferView
      const bytes = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)
      const View = (value as unknown as { constructor: new (buffer: ArrayBuffer) => unknown })
        .constructor
      return new View(bytes as ArrayBuffer)
    }
    if (value instanceof Map) {
      const result = new Map<unknown, unknown>()
      seen.set(source, result)
      value.forEach((entry, key) => {
        result.set(cloneValue(key, seen), cloneValue(entry, seen))
      })
      return result
    }
    if (value instanceof Set) {
      const result = new Set<unknown>()
      seen.set(source, result)
      value.forEach((entry) => {
        result.add(cloneValue(entry, seen))
      })
      return result
    }
    if (Array.isArray(value)) {
      const result: unknown[] = []
      seen.set(source, result)
      value.forEach((entry, index) => {
        result[index] = cloneValue(entry, seen)
      })
      return result
    }
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      return value
    }
    if (value instanceof Error) {
      const result = new Error(value.message)
      result.name = value.name
      seen.set(source, result)
      return result
    }
    const result = Object.create(Object.getPrototypeOf(value)) as Record<string, unknown>
    seen.set(source, result)
    Object.keys(value as Record<string, unknown>).forEach((key) => {
      result[key] = cloneValue((value as Record<string, unknown>)[key], seen)
    })
    return result
  }

  scope.structuredClone = (value: unknown): unknown => cloneValue(value, new Map<object, unknown>())
}

// ── Blob 读字节（Chromium 76）───────────────────────────────────────────
// 附件落盘、导入 ZIP、自动备份都要先拿 ArrayBuffer；老内核只有 FileReader

if (typeof Blob !== 'undefined' && typeof Blob.prototype.arrayBuffer !== 'function') {
  define(Blob.prototype, 'arrayBuffer', function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        resolve(reader.result as ArrayBuffer)
      }
      reader.onerror = () => {
        reject(reader.error ?? new Error('读取文件失败'))
      }
      reader.readAsArrayBuffer(this)
    })
  })
}

if (typeof Blob !== 'undefined' && typeof Blob.prototype.text !== 'function') {
  define(Blob.prototype, 'text', function text(this: Blob): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        resolve(String(reader.result))
      }
      reader.onerror = () => {
        reject(reader.error ?? new Error('读取文件失败'))
      }
      reader.readAsText(this)
    })
  })
}

// ── URL.canParse（Chromium 120）─────────────────────────────────────────
// 图表 chunk（mermaid）用它校验链接

const urlScope = URL as unknown as Record<string, unknown>

if (typeof urlScope.canParse !== 'function') {
  urlScope.canParse = (input: string, base?: string): boolean => {
    try {
      if (base === undefined) {
        void new URL(input)
      } else {
        void new URL(input, base)
      }
      return true
    } catch {
      return false
    }
  }
}

// ── Intl.Segmenter（Chromium 87）────────────────────────────────────────
// 图表 chunk 用它切词；老内核没有，退化成按码点切（足够画图，不影响正文渲染）

const intlScope = Intl as unknown as Record<string, unknown>

if (typeof intlScope.Segmenter !== 'function') {
  intlScope.Segmenter = function Segmenter(): { segment: (input: string) => unknown[] } {
    return {
      segment: (input: string): unknown[] => {
        const text = String(input)
        const segments: unknown[] = []
        let index = 0
        for (const chunk of text) {
          segments.push({ segment: chunk, index, input: text })
          index += chunk.length
        }
        return segments
      },
    }
  }
}

// ── ResizeObserver（Chromium 64）────────────────────────────────────────
// 消息列表贴底、输入框尺寸、浮层定位都靠它；缺了是直接 ReferenceError

if (typeof scope.ResizeObserver === 'undefined') {
  const watching: ResizeObserverPolyfill[] = []
  let timer = 0

  const measure = (target: Element): string => {
    const rect = target.getBoundingClientRect()
    return `${Math.round(rect.width)}x${Math.round(rect.height)}`
  }

  const check = (): void => {
    for (const instance of watching.slice()) {
      const entries: ResizeObserverEntry[] = []
      instance.targets.forEach((target) => {
        if (!target.isConnected) {
          instance.targets.delete(target)
          instance.sizes.delete(target)
          return
        }
        const size = measure(target)
        if (instance.sizes.get(target) === size) {
          return
        }
        instance.sizes.set(target, size)
        const rect = target.getBoundingClientRect()
        entries.push({ target, contentRect: rect } as unknown as ResizeObserverEntry)
      })
      if (instance.targets.size === 0) {
        const index = watching.indexOf(instance)
        if (index >= 0) {
          watching.splice(index, 1)
        }
      }
      if (entries.length > 0) {
        instance.callback(entries, instance as unknown as ResizeObserver)
      }
    }
    if (watching.length === 0 && timer !== 0) {
      clearInterval(timer)
      timer = 0
    }
  }

  const schedule = (): void => {
    if (timer === 0) {
      timer = setInterval(check, 250) as unknown as number
    }
    setTimeout(check, 0)
  }

  window.addEventListener('resize', check)
  window.addEventListener('orientationchange', check)

  class ResizeObserverPolyfill {
    readonly callback: ResizeObserverCallback
    readonly targets = new Set<Element>()
    readonly sizes = new Map<Element, string>()

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      watching.push(this)
    }

    observe(target: Element): void {
      this.targets.add(target)
      this.sizes.delete(target)
      schedule()
    }

    unobserve(target: Element): void {
      this.targets.delete(target)
      this.sizes.delete(target)
    }

    disconnect(): void {
      this.targets.clear()
      this.sizes.clear()
    }
  }

  scope.ResizeObserver = ResizeObserverPolyfill
}
