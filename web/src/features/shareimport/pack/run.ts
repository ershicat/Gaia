import { diagError, diagRecord, emit, on } from '../../../platform/index.js'
import { generateText } from '../../../services/api/text.js'
import { useSettings } from '../../../services/settings.js'
import type { Session } from '../../../services/chat/types.js'
import { buildRoleCard } from './parse.js'
import { PACK_SYSTEM, buildMaterial, packPrompt } from './prompt.js'

/** 大素材（几十万 token）生成可能几分钟，给足超时；超时等于放弃，不写半个角色 */
const TIMEOUT_MS = 300_000
/** 等 roles 落库回执的时间；超时当作"已提交"，不让页面一直转 */
const RESULT_TIMEOUT_MS = 30_000

export type PackOutcome = { ok: boolean; message: string }

const waitForResult = (): Promise<PackOutcome | null> =>
  new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      unsubscribe()
      resolve(null)
    }, RESULT_TIMEOUT_MS)
    const unsubscribe = on('shareimport:roleCardResult', (payload) => {
      window.clearTimeout(timer)
      unsubscribe()
      resolve(payload)
    })
  })

const askModel = async (system: string, prompt: string): Promise<string> => {
  const settings = useSettings.getState()
  const apiKey = settings.apiKey
  if (!apiKey) {
    throw new Error('还没有配置 API Key')
  }
  return generateText(apiKey, settings.memoryModel ?? settings.model, system, prompt, TIMEOUT_MS)
}

/**
 * 把一条已导入的会话生成成角色卡：
 * 组素材 → 一次后台调用 → 解析校验 → 发事件交给 roles 落库 → 等回执。
 * 解析失败重试一次（把错误回喂），仍失败就返回原因，不回执、不落半个角色。
 */
export const runRolePack = async (input: {
  session: Session
  title: string
}): Promise<PackOutcome> => {
  const material = buildMaterial(input.session)
  if (material.lines === 0) {
    return { ok: false, message: '这条会话没有可用的正文，没法生成角色卡' }
  }
  const covered = input.session.messages.length
  const prompt = packPrompt(material, input.title)
  diagRecord(
    'info',
    'rolepack',
    '开始生成角色卡',
    `${material.lines} 条素材 · ${material.text.length} 字 · 截断=${material.truncated}`
  )
  const started = Date.now()
  try {
    let raw = ''
    let result = buildRoleCard('', input.title, covered)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      raw = await askModel(
        PACK_SYSTEM,
        attempt === 0
          ? prompt
          : `${prompt}\n\n上一次的输出没能解析（${result.ok ? '' : result.message}）。请只输出一个合法 JSON，不要任何其它文字。`
      )
      result = buildRoleCard(raw, input.title, covered)
      if (result.ok) {
        break
      }
    }
    if (!result.ok) {
      diagRecord('warn', 'rolepack', `生成失败：${result.message}`, `耗时 ${Date.now() - started}ms`)
      return { ok: false, message: result.message }
    }
    const waits = waitForResult()
    emit('shareimport:roleCard', { card: result.card, sourceSessionId: input.session.id })
    const ack = await waits
    diagRecord(
      'info',
      'rolepack',
      `角色「${result.name}」已提交`,
      `${Date.now() - started}ms · 输出 ${raw.length} 字${result.warnings.length > 0 ? ` · ${result.warnings.join('；')}` : ''}`
    )
    if (!ack) {
      return { ok: true, message: `角色「${result.name}」已提交，稍后可在角色库查看` }
    }
    return ack
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    diagError('rolepack', error, '生成角色卡失败')
    return { ok: false, message }
  }
}
