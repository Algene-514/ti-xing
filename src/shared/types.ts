export type Rating = 1 | 2 | 3

export type Status = '新题' | '已逾期' | '今日到期' | '未到期' | '已归档'

export type FilterKey = 'all' | 'today' | 'overdue'

export interface QuestionRow {
  id: number
  content: string
  answer: string
  analysis: string | null
  n: number
  s: number
  d: number
  last_reviewed_at: number | null
  next_due: number | null
  created_at: number
  updated_at: number
  /** v1.3（user_version 3）：题干纯文本首行，供列表显示 */
  title_text?: string | null
  /** v1.3：题干纯文本指纹，去重唯一口径（见 shared/hash.ts） */
  content_hash?: string | null
  /** v1.4（user_version 4）：题目来源，便于日后批量清理 AI 生成的废题 */
  source?: QuestionSource | null
  /** v1.7（user_version 5）：「重新学习」的时间点；这之前的自评不计入顽固判定 */
  leech_reset_at?: number | null
  /** v1.8（user_version 6）：归档时间；非空 = 已归档（不进题库、不参与调度、不弹窗） */
  archived_at?: number | null
  /** v1.10（user_version 7）：简答题标记（1 = 简答题，复习时先写答案、可由 AI 打分） */
  short_answer?: number | null
}

/** v1.4：题目来源 */
export type QuestionSource = 'manual' | 'import' | 'ai'

export interface QuestionView extends QuestionRow {
  status: Status
  /** 可提取性；新题为 null（不显示 R=0.00） */
  r: number | null
  /** 逾期天数（>=0） */
  daysOverdue: number
  /** 距到期天数；新题为 null */
  daysToDue: number | null
  /** v1.2 标签（列表行显示前 3 个，其余折叠为 +N） */
  tags: string[]
  /** v1.7 顽固题：最近连续多次「不会」，默认不进复习批次 */
  leech: boolean
  /** v1.8 是否已归档 */
  archived?: boolean
  /** v1.10 是否简答题 */
  shortAnswer?: boolean
}

/** v1.2 标签（只包含至少关联一道题的标签） */
export interface TagInfo {
  id: number
  name: string
  count: number
}

/** v1.2 标签名上限（字符数，非字节）；db 层截断，UI 层提示 */
export const TAG_MAX_LEN = 12

export interface Settings {
  enabled: boolean
  intervalMin: number
  batchSize: number
  retention: number
  autostart: boolean
  /** v1.1.0 免打扰 */
  dndEnabled: boolean
  /** "22:00" */
  dndStart: string
  /** "08:00" */
  dndEnd: string
  /** v1.1.0 三秒提示条（写死 3，留 key 只为将来调） */
  prenudgeSeconds: number
  /** v1.4.0 AI 出题：OpenAI 兼容 base_url（空 = 未配置，入口会提示去设置） */
  llmBaseUrl: string
  /** v1.4.0 模型名（空则用 DEFAULT_LLM_MODEL） */
  llmModel: string
  /** v1.4.0 每次生成题数 1–10 */
  llmCount: number
}

export interface StatusSnapshot {
  total: number
  pending: number
  nextFireInMin: number
  enabled: boolean
  /** 此刻是否处于免打扰 */
  dnd: boolean
  /** 免打扰结束时的时间文本，如 "08:00"；非 DND 时为空串 */
  dndResumeText: string
  /** v1.8 已归档题数 */
  archived: number
}

/** 稍后（v1.1.1）：当日第 4 次起无效 */
export interface SnoozeState {
  allowed: boolean
  usedToday: number
}

export interface QuizItem {
  id: number
  content: string
  answer: string
  analysis: string | null
  status: Status
  daysOverdue: number
  isNew: boolean
  /** v1.8：这道题今天已复习满 MAX_PER_DAY 次（只提醒，不拦截） */
  overCap?: boolean
  /** v1.10：简答题（先给作答框，可由 AI 打分并自动自评） */
  shortAnswer?: boolean
}

/** v1.10：AI 对简答题作答的评分结果（不落库） */
export interface GradeResult {
  /** 0–10，可带一位小数 */
  score: number
  /** 由分数自动映射的自评档位（≥8 答对 3，≥4 模糊 2，其余不会 1） */
  rating: Rating
  /** 命中的关键要点（最多 4 条） */
  hits: string[]
  /** 遗漏或答错的关键要点（最多 4 条） */
  missing: string[]
  /** 一句话点评 */
  comment: string
}

export type QuizEmptyReason = 'empty' | 'capped'

/** v1.9：一轮复习结束后的轻量战报（只活在这一轮，不落库） */
export interface RoundSummary {
  /** 本轮有自评的题数（跳过/稍后不计） */
  total: number
  /** 不会 / 模糊 / 答对 的题数 */
  r1: number
  r2: number
  r3: number
  /** 记忆强度 S 涨了的题数（「记得更牢了」） */
  improved: number
  /** 已拼好的展示文本 */
  text: string
}

export interface LaunchResult {
  ok: boolean
  reason?: QuizEmptyReason
  count?: number
  /** v1.8：本批全是已达当日建议上限的题（仅提醒） */
  remind?: 'daily-cap'
}

export interface ImportFile {
  name: string
  text: string
}

export interface ImportResult {
  inserted: number
  skipped: number
  failed: number
}

/** v1.3.0 导入预览里的一行（只带展示字段，题干全文留在主进程缓存） */
export interface ImportPreviewItem {
  /** 主进程 pending 缓存里的下标，提交时只回传它 */
  index: number
  title: string
  tags: string[]
  difficulty: number
  /** 题干/答案/解析里引用到的图片张数（预览用，不复制文件） */
  images: number
  /** 库中已有同一指纹 → 灰显、默认不勾、不可勾 */
  duplicate: boolean
  source: string
}

export interface ImportPreview {
  /** 一次性句柄：主进程持有解析结果，提交时按 id 取回 */
  id: string
  files: number
  /** 解析出 0 道题或读失败的文件数 */
  failedFiles: number
  items: ImportPreviewItem[]
  /** v1.4：预览顶部的一次性提示（如"笔记较长，只用了前 8000 字"） */
  notice?: string
}

export interface ImportCommitResult {
  inserted: number
  skipped: number
  failed: number
  imagesCopied: number
  imagesSkipped: number
}

/** 提交阶段真正入库的一条（主进程内部类型：文本已定稿、图片引用已改写为 asset://） */
export interface ImportCommitItem {
  content: string
  answer: string
  analysis: string
  tags: string[]
  difficulty: number
  contentHash: string
  titleText: string
  /** v1.4：来源标记，缺省 manual */
  source?: QuestionSource
}

/** v1.4.0 模型出的一道题（清洗后的结构，与导入管道同构） */
export interface LlmQuestion {
  content: string
  answer: string
  analysis: string
}

/** v1.4.0 Key 状态：key 明文永不出主进程，这里只给掩码 */
export interface LlmKeyState {
  hasKey: boolean
  /** 形如 sk-****1a2b；没有 key 时为空串 */
  hint: string
  /** safeStorage 是否可用（不可用则拒绝保存明文） */
  encryptAvailable: boolean
}

export interface QuestionInput {
  content: string
  answer: string
  analysis: string
  /** v1.2 标签；缺省视为空数组 */
  tags?: string[]
  /** v1.3：新题 D 初始值 1–10，缺省 5（之后由评分算法接管，不回溯） */
  difficulty?: number
  /** v1.10：简答题标记（缺省 false） */
  shortAnswer?: boolean
}
