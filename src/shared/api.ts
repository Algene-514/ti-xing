import type {
  FilterKey,
  GradeResult,
  ImportCommitResult,
  ImportFile,
  ImportPreview,
  ImportResult,
  LaunchResult,
  LlmKeyState,
  QuestionInput,
  QuestionView,
  QuizItem,
  Rating,
  RoundSummary,
  Settings,
  SnoozeState,
  StatusSnapshot,
  TagInfo
} from './types'

export interface Ok<T> {
  ok: true
  data: T
}
export interface Err {
  ok: false
  error: string
}
export type Res<T> = Ok<T> | Err

/** preload 通过 contextBridge 暴露为 window.tixing */
export interface TixingApi {
  /** v1.2：tag 为单选标签筛选（null = 不筛）；v1.8 archived=true 查已归档题目 */
  list(filter: FilterKey, q: string, tag?: string | null, archived?: boolean): Promise<Res<QuestionView[]>>
  get(id: number): Promise<Res<QuestionView | null>>
  create(input: QuestionInput): Promise<Res<number>>
  update(id: number, input: QuestionInput): Promise<Res<null>>
  remove(id: number): Promise<Res<null>>
  /** v1.8：单题归档 / 取消归档 */
  archive(id: number, archived: boolean): Promise<Res<null>>
  /** v1.8：按标签批量归档（archived=false 为批量取消归档），返回题数 */
  archiveByTag(tag: string, archived?: boolean): Promise<Res<number>>
  /** v1.8：按标签批量删除，返回删除题数 */
  removeByTag(tag: string): Promise<Res<number>>
  importFiles(files: ImportFile[]): Promise<Res<ImportResult>>
  /** v1.3.0：选文件/文件夹 → 主进程解析+判重 → 预览（取消返回 null）；paths 非空时跳过对话框 */
  importPreview(kind: 'files' | 'dir', paths?: string[]): Promise<Res<ImportPreview | null>>
  /** v1.3.0：按预览下标提交（只传 index，题干全文留在主进程） */
  importCommit(previewId: string, indices: number[]): Promise<Res<ImportCommitResult>>
  /** v1.4.0：Key 状态（明文永不出主进程，只给掩码） */
  llmKeyState(): Promise<Res<LlmKeyState>>
  /** v1.4.0：写入/清空 API Key（空串 = 清空） */
  llmSetKey(key: string): Promise<Res<LlmKeyState>>
  /** v1.4.0：选一篇笔记 → 调模型出题 → 返回与导入同构的预览（取消返回 null） */
  llmGenerate(filePath?: string): Promise<Res<ImportPreview | null>>
  /** v1.6：弹窗答案态答疑——单问单答，上下文由主进程按 id 从库里取（不带历史） */
  llmAsk(quizId: number, question: string): Promise<Res<{ answer: string }>>
  /** v1.10：简答题 AI 打分（0–10 分 + 命中/遗漏 + 点评；上下文由主进程按 id 从库里取） */
  llmGrade(quizId: number, answer: string): Promise<Res<GradeResult>>
  /** v1.7：顽固题「重新学习」——s/d 回初始值，判定从此刻重新计数 */
  resetLeech(id: number): Promise<Res<QuestionView | null>>
  /** v1.5.0：把图片字节落进 userData/assets，返回 asset:// 地址（题目表单粘贴/拖放用） */
  assetSave(bytes: Uint8Array, ext: string): Promise<Res<{ url: string; name: string }>>
  /** v1.2 标签列表（只含有关联题目的标签）；v1.8 archived=true 只统计已归档题 */
  tags(archived?: boolean): Promise<Res<TagInfo[]>>
  getSettings(): Promise<Res<Settings>>
  setSettings(patch: Partial<Settings>): Promise<Res<Settings>>
  status(): Promise<Res<StatusSnapshot>>
  startQuizNow(): Promise<Res<LaunchResult>>
  getBatch(): Promise<Res<QuizItem[]>>
  rate(id: number, rating: Rating): Promise<Res<null>>
  done(): Promise<Res<null>>
  skip(id: number): Promise<Res<null>>
  /** v1.1.1 稍后 10 分钟（弹窗内 S）；id = 当前题（写 rating = −1 日志） */
  snooze(id: number): Promise<Res<null>>
  snoozeState(): Promise<Res<SnoozeState>>
  /** v1.1.0 提示条被点击 / 按 Esc 顺延 */
  prenudgeSkip(): Promise<void>
  /** v1.9：订阅每轮复习战报（主窗口收到后显示一行，几秒后自动消失）；返回取消订阅函数 */
  onRoundSummary(cb: (summary: RoundSummary) => void): () => void
  backup(): Promise<Res<string | null>>
  restore(): Promise<Res<boolean>>
  quit(): Promise<void>
}
