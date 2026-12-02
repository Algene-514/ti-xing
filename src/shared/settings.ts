import type { Settings } from './types'
import { LLM_COUNT_MAX, LLM_COUNT_MIN } from './llmParse.ts'

/** v1.2.1：间隔自定义范围（分钟） */
export const INTERVAL_MIN = 10
export const INTERVAL_MAX = 240

/** v1.2.1：保持率自定义范围（小数） */
export const RETENTION_MIN = 0.6
export const RETENTION_MAX = 0.99

/** 间隔必须是在 10–240 之间的整数分钟 */
export function isValidInterval(min: number): boolean {
  return Number.isInteger(min) && min >= INTERVAL_MIN && min <= INTERVAL_MAX
}

/** 保持率必须落在 0.60–0.99（含两位小数） */
export function isValidRetention(r: number): boolean {
  return Number.isFinite(r) && r >= RETENTION_MIN && r <= RETENTION_MAX
}

/** v1.4.0：每次 AI 出题数必须是 1–10 的整数 */
export function isValidLlmCount(n: number): boolean {
  return Number.isInteger(n) && n >= LLM_COUNT_MIN && n <= LLM_COUNT_MAX
}

/** base_url 规范化：去空白、去尾部斜杠（拼 /chat/completions 时不会出现双斜杠） */
export function normalizeBaseUrl(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\/+$/, '')
}

/**
 * v1.2.1：把 patch 中越界的设置项回退为当前值，其余字段原样合并。
 * 主进程 settings:set 用它兜底，渲染层也用它做同一套判断。
 */
export function normalizeSettings(patch: Partial<Settings>, cur: Settings): Settings {
  const next: Settings = { ...cur, ...patch }
  if (!isValidInterval(next.intervalMin)) next.intervalMin = cur.intervalMin
  if (!isValidRetention(next.retention)) next.retention = cur.retention
  // v1.4.0：AI 出题三项。base_url 允许空（= 未配置）；model 空了就保留原值
  if (!isValidLlmCount(next.llmCount)) next.llmCount = cur.llmCount
  next.llmBaseUrl = normalizeBaseUrl(next.llmBaseUrl)
  const model = String(next.llmModel ?? '').trim()
  next.llmModel = model || cur.llmModel
  return next
}
