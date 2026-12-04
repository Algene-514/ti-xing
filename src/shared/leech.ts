// v1.7 Leech（顽固题）判定 —— 纯函数，只认"最近几次自评"这个事实。
//
// 由来：实测 3 道题（penalty / residual / revenue）吃掉了 31% 的复习名额、
// 贡献 71% 的"不会"，S 已经触底 0.10 还在照常排队 —— 题目本身没坏，
// 是**现在学不会**。继续按普通题调度，等于每次复习有三分之一的时间在陪它们演戏。
//
// 判定口径：最近连续 LEECH_STREAK 次自评全是「不会」。
// 只数 rating 1–3（0 = Esc 跳过、−1 = 稍后，都不算学习反馈）。
// "重新学习"会把 leech_reset_at 推到现在，判定从那一刻重新开始数。

/** 连续多少次「不会」判定为顽固 */
export const LEECH_STREAK = 4

/** 最近 total 次里 wrong 次不会，且样本够 → 顽固 */
export function isLeechStats(total: number, wrong: number, streak = LEECH_STREAK): boolean {
  return total >= streak && wrong >= streak
}

/** 从"最近 N 次（新→旧）的自评"判断（测试与调用方都用这个口径） */
export function isLeechFromRecent(ratings: number[], streak = LEECH_STREAK): boolean {
  const recent = ratings.slice(0, streak)
  if (recent.length < streak) return false
  return recent.every((r) => r === 1)
}
