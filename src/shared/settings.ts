import type { Settings } from './types'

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

/**
 * v1.2.1：把 patch 中越界的设置项回退为当前值，其余字段原样合并。
 * 主进程 settings:set 用它兜底，渲染层也用它做同一套判断。
 */
export function normalizeSettings(patch: Partial<Settings>, cur: Settings): Settings {
  const next: Settings = { ...cur, ...patch }
  if (!isValidInterval(next.intervalMin)) next.intervalMin = cur.intervalMin
  if (!isValidRetention(next.retention)) next.retention = cur.retention
  return next
}
