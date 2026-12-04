// v1.7 Leech（顽固题）判定 —— 纯函数，只认"最近几次自评"这个事实。
//
// 由来：实测 3 道题（penalty / residual / revenue）吃掉了 31% 的复习名额、
// 贡献 71% 的"不会"，S 已经触底还在照常排队 —— 题目本身没坏，
// 是**现在学不会**。继续按普通题调度，等于每次复习有三分之一的时间在陪它们演戏。
//
// 判定口径（2026-12-05 用真实数据校准过两次）：
//   第一版用"连续 4 次全是不会" → 真实数据里一道都触发不了，因为轨迹是
//   `1,1,2,1,3,1` 这种，中间夹一个"模糊"就把连续打断了。
//   现口径 = **最近 6 次自评里 ≥4 次「不会」**，正好抓住 penalty(4/6) 与
//   revenue(4/6)，放过 residual(2/6，S=2.03，其实学得还行)。
//
// 只数 rating 1–3：0 = Esc 跳过、−1 = 稍后，都是**时机信号**不是学习反馈。
// "重新学习"会把 leech_reset_at 推到现在，判定从那一刻重新开始数。

/** 看最近多少次自评 */
export const LEECH_WINDOW = 6
/** 其中至少几次「不会」才算顽固（也要求样本至少这么多） */
export const LEECH_WRONG = 4

/**
 * 窗口内 total 次自评里 wrong 次不会 → 顽固。
 * `latest` 是最近一次的自评：**只要最近一次不是「不会」，就立刻解除** ——
 * 否则会出现"我明明连着答对两次了，它还标着顽固"的荒谬感。
 */
export function isLeechStats(total: number, wrong: number, latest?: number): boolean {
  if (latest !== undefined && latest !== 1) return false
  return total >= LEECH_WRONG && wrong >= LEECH_WRONG
}

/** 从"最近 N 次（新→旧）的自评"判断（测试与调用方都用这个口径） */
export function isLeechFromRecent(ratings: number[], window = LEECH_WINDOW): boolean {
  const recent = ratings.slice(0, window)
  if (recent.length < LEECH_WRONG) return false
  if (recent[0] !== 1) return false
  return recent.filter((r) => r === 1).length >= LEECH_WRONG
}
