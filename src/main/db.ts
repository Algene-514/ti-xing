import Database from 'better-sqlite3'
import type {
  ImportCommitItem,
  ImportFile,
  ImportResult,
  QuestionInput,
  QuestionRow,
  QuestionView,
  Settings,
  TagInfo
} from '../shared/types'
import { TAG_MAX_LEN } from '../shared/types'
import { compareByR, startOfToday, toView } from '../shared/derive'
import { localDateKey } from '../shared/dnd'
import { calculateNextReview, R_NEW, type Rating } from '../shared/srs'
import { normalizeDifficulty, parseDocument } from '../shared/parse'
import { contentHash } from '../shared/hash'
import { titleTextOf } from '../shared/plain'
import { LEECH_WINDOW, isLeechStats } from '../shared/leech'

const DAY = 86_400_000

const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  intervalMin: 90,
  batchSize: 5,
  retention: 0.85,
  autostart: true,
  dndEnabled: false,
  dndStart: '22:00',
  dndEnd: '08:00',
  prenudgeSeconds: 3,
  // v1.4.0：默认留空 —— 未配置时入口提示去设置，不发任何请求
  llmBaseUrl: '',
  llmModel: 'deepseek-chat',
  llmCount: 5
}

/** 同一 content 已存在（唯一索引冲突） */
export class DuplicateQuestionError extends Error {
  constructor() {
    super('DUPLICATE')
  }
}

/** 标签名截断到 TAG_MAX_LEN 个字符（按 Unicode 字符计数，避免把 emoji 拆坏） */
function truncateTag(raw: string): string {
  const chars = Array.from(raw.trim())
  return chars.length > TAG_MAX_LEN ? chars.slice(0, TAG_MAX_LEN).join('') : raw.trim()
}

export class Store {
  readonly path: string
  private db: Database.Database
  /** user_version >= 2：标签表可用。备份失败导致迁移中止时为 false（v1.2 §4） */
  private v2Ready: boolean
  /** user_version >= 3：title_text / content_hash 可用。迁移中止时降级为 v1 的去重方式 */
  private v3Ready: boolean
  /** user_version >= 4：source 列可用（v1.4.0，标 manual/import/ai） */
  private v4Ready: boolean
  /** user_version >= 5：leech_reset_at 列可用（v1.7 顽固题） */
  private v5Ready: boolean
  /** user_version >= 6：archived_at 列可用（v1.8 归档） */
  private v6Ready: boolean
  /** user_version >= 7：short_answer 列可用（v1.10 简答题 AI 评分） */
  private v7Ready: boolean

  constructor(path: string) {
    this.path = path
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('busy_timeout = 5000') // 单实例降级为双开时的兜底：并发写排队 5 秒，而不是直接 SQLITE_BUSY
    this.db.pragma('foreign_keys = ON') // better-sqlite3 默认关闭，不开级联等于没写
    this.migrate()
    this.v2Ready = this.getUserVersion() >= 2
    this.v3Ready = this.getUserVersion() >= 3
    this.v4Ready = this.getUserVersion() >= 4
    this.v5Ready = this.getUserVersion() >= 5
    this.v6Ready = this.getUserVersion() >= 6
    this.v7Ready = this.getUserVersion() >= 7
  }

  inner(): Database.Database {
    return this.db
  }

  /** 建表只在 user_version = 0 时做一次；以后加列靠它判断，不引入迁移框架 */
  private migrate(): void {
    const version = this.db.pragma('user_version', { simple: true }) as number
    if (version >= 1) return
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS question (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        content          TEXT NOT NULL,
        answer           TEXT NOT NULL DEFAULT '',
        analysis         TEXT,
        n                INTEGER DEFAULT 0,
        s                REAL    DEFAULT 1.0,
        d                REAL    DEFAULT 5.0,
        last_reviewed_at INTEGER,
        next_due         INTEGER,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_question_due ON question(next_due);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_question_content ON question(content);

      CREATE TABLE IF NOT EXISTS review_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        question_id INTEGER NOT NULL REFERENCES question(id) ON DELETE CASCADE,
        reviewed_at INTEGER NOT NULL,
        rating      INTEGER NOT NULL,
        r_before    REAL,
        s_after     REAL,
        d_after     REAL
      );
      CREATE INDEX IF NOT EXISTS idx_log_question ON review_log(question_id);
      CREATE INDEX IF NOT EXISTS idx_log_time     ON review_log(reviewed_at);

      CREATE TABLE IF NOT EXISTS setting (k TEXT PRIMARY KEY, v TEXT);
    `)
    this.db.pragma('user_version = 1')
  }

  // ---------- 迁移（v1.2 §4 / v1.3 §3） ----------

  /** 当前 PRAGMA user_version */
  getUserVersion(): number {
    return this.db.pragma('user_version', { simple: true }) as number
  }

  /** v3 是否可用（列已建、可写 title_text / content_hash） */
  isV3Ready(): boolean {
    return this.v3Ready
  }

  private hasColumn(table: string, column: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    return cols.some((c) => c.name === column)
  }

  /**
   * v1 → v2：只建 tag / question_tag 表与索引。
   * 调用方（主进程 bootstrap）必须先成功备份、再调用本方法；备份失败不得调用。
   * 事务失败会整体回滚，user_version 保持 1。
   */
  migrateToV2(): void {
    const tx = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tag (
          id   INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE
        );
        CREATE TABLE IF NOT EXISTS question_tag (
          question_id INTEGER NOT NULL REFERENCES question(id) ON DELETE CASCADE,
          tag_id      INTEGER NOT NULL REFERENCES tag(id)      ON DELETE CASCADE,
          PRIMARY KEY (question_id, tag_id)
        );
        CREATE INDEX IF NOT EXISTS idx_qt_tag ON question_tag(tag_id);
      `)
      this.db.pragma('user_version = 2')
    })
    tx()
    this.v2Ready = true
  }

  /**
   * v2 → v3（v1.3 草案 §3）：只加列 + 回填，不建新表。
   * 调用方必须先成功备份，备份失败不得调用；事务失败整体回滚、user_version 保持 2。
   *
   * 顺序：加列 → 回填 → 推版本 →（事务外）建去重索引。
   * 唯一索引放事务外：老库若真有「纯文本相同」的重复题，建 UNIQUE 会失败，
   * 此时退化为普通索引，迁移本身不回滚 —— 否则用户永远升不上来。
   */
  migrateToV3(): { uniqueIndex: boolean } {
    const tx = this.db.transaction(() => {
      if (!this.hasColumn('question', 'title_text')) {
        this.db.exec('ALTER TABLE question ADD COLUMN title_text TEXT')
      }
      if (!this.hasColumn('question', 'content_hash')) {
        this.db.exec('ALTER TABLE question ADD COLUMN content_hash TEXT')
      }
      // 旧去重机制下线：v1 遗留的题干原文全文唯一索引。留着会让 skipped 有两个来源。
      this.db.exec('DROP INDEX IF EXISTS idx_question_content')

      // 幂等回填：只补还没填的行，重跑不会覆盖用户后续编辑
      const rows = this.db
        .prepare('SELECT id, content FROM question WHERE title_text IS NULL OR content_hash IS NULL')
        .all() as { id: number; content: string }[]
      const upd = this.db.prepare('UPDATE question SET title_text = ?, content_hash = ? WHERE id = ?')
      for (const r of rows) upd.run(titleTextOf(r.content), contentHash(r.content), r.id)

      this.db.pragma('user_version = 3')
    })
    tx()

    let uniqueIndex = true
    try {
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_question_hash ON question(content_hash)')
    } catch {
      uniqueIndex = false
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_question_hash ON question(content_hash)')
    }
    this.v3Ready = true
    return { uniqueIndex }
  }

  /**
   * v3 → v4（v1.4.0）：只加一列 `source`，标题目来源 manual / import / ai。
   * 老数据一律视为 manual（它们确实是手录或早期导入的，且无法追溯区分）。
   * 只为了"将来能批量清掉 AI 出的废题"，不参与任何查询逻辑。
   */
  migrateToV4(): void {
    const tx = this.db.transaction(() => {
      if (!this.hasColumn('question', 'source')) {
        this.db.exec("ALTER TABLE question ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'")
      }
      this.db.pragma('user_version = 4')
    })
    tx()
    this.v4Ready = true
  }

  /** v4 是否可用 */
  isV4Ready(): boolean {
    return this.v4Ready
  }

  /**
   * v4 → v5（v1.7）：只加一列 `leech_reset_at`（「重新学习」的时间点）。
   * ALTER TABLE ADD COLUMN 是 SQLite 最安全的操作：不重写表、不动旧数据。
   * 默认 0 = 从来没重置过，所有历史自评都计入顽固判定。
   */
  migrateToV5(): void {
    const tx = this.db.transaction(() => {
      if (!this.hasColumn('question', 'leech_reset_at')) {
        this.db.exec('ALTER TABLE question ADD COLUMN leech_reset_at INTEGER NOT NULL DEFAULT 0')
      }
      this.db.pragma('user_version = 5')
    })
    tx()
    this.v5Ready = true
  }

  /** v5 是否可用 */
  isV5Ready(): boolean {
    return this.v5Ready
  }

  /**
   * v5 → v6（v1.8）：只加一列 `archived_at`（归档时间）。
   * 非空 = 已归档：不进正常题库、不参与调度、不弹窗，可在「已归档的题目」里查看/取消归档。
   * 备份失败时主进程不会调用本方法，功能降级但题库照常可用。
   */
  migrateToV6(): void {
    const tx = this.db.transaction(() => {
      if (!this.hasColumn('question', 'archived_at')) {
        this.db.exec('ALTER TABLE question ADD COLUMN archived_at INTEGER')
      }
      this.db.pragma('user_version = 6')
    })
    tx()
    this.v6Ready = true
  }

  /** v6 是否可用 */
  isV6Ready(): boolean {
    return this.v6Ready
  }

  /**
   * v6 → v7（v1.10）：只加一列 `short_answer`（简答题标记，0/1，默认 0）。
   * 迁不出来时功能降级：所有题按非简答题处理，旧流程照常。
   */
  migrateToV7(): void {
    const tx = this.db.transaction(() => {
      if (!this.hasColumn('question', 'short_answer')) {
        this.db.exec('ALTER TABLE question ADD COLUMN short_answer INTEGER NOT NULL DEFAULT 0')
      }
      this.db.pragma('user_version = 7')
    })
    tx()
    this.v7Ready = true
  }

  /** v7 是否可用 */
  isV7Ready(): boolean {
    return this.v7Ready
  }

  // ---------- 设置 ----------

  getSettings(): Settings {
    const rows = this.db.prepare('SELECT k, v FROM setting').all() as { k: string; v: string }[]
    const m = new Map(rows.map((r) => [r.k, r.v]))
    const flag = (k: string, def: boolean): boolean => {
      const v = m.get(k)
      return v === undefined ? def : v !== '0'
    }
    return {
      enabled: flag('enabled', DEFAULT_SETTINGS.enabled),
      intervalMin: Number(m.get('interval_min') ?? DEFAULT_SETTINGS.intervalMin),
      batchSize: Number(m.get('batch_size') ?? DEFAULT_SETTINGS.batchSize),
      retention: Number(m.get('retention') ?? DEFAULT_SETTINGS.retention),
      autostart: flag('autostart', DEFAULT_SETTINGS.autostart),
      dndEnabled: flag('dnd_enabled', DEFAULT_SETTINGS.dndEnabled),
      dndStart: m.get('dnd_start') ?? DEFAULT_SETTINGS.dndStart,
      dndEnd: m.get('dnd_end') ?? DEFAULT_SETTINGS.dndEnd,
      prenudgeSeconds: Number(m.get('prenudge_seconds') ?? DEFAULT_SETTINGS.prenudgeSeconds),
      llmBaseUrl: m.get('llm_base_url') ?? DEFAULT_SETTINGS.llmBaseUrl,
      llmModel: m.get('llm_model') ?? DEFAULT_SETTINGS.llmModel,
      llmCount: Number(m.get('llm_count') ?? DEFAULT_SETTINGS.llmCount)
    }
  }

  /** 当日已用「稍后」次数；跨天自动归零（不写日志、不动任何 next_due） */
  snoozeToday(now: number): number {
    const key = localDateKey(new Date(now))
    const rows = this.db
      .prepare("SELECT k, v FROM setting WHERE k IN ('snooze_date','snooze_count')")
      .all() as { k: string; v: string }[]
    const m = new Map(rows.map((r) => [r.k, r.v]))
    if (m.get('snooze_date') !== key) return 0
    return Number(m.get('snooze_count') ?? 0)
  }

  bumpSnooze(now: number): number {
    const used = this.snoozeToday(now) + 1
    this.setSetting('snooze_date', localDateKey(new Date(now)))
    this.setSetting('snooze_count', String(used))
    return used
  }

  setSetting(k: string, v: string): void {
    this.db
      .prepare('INSERT INTO setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, v)
  }

  /** 读一个设置项（不存在返回 null）。v1.4.0 用它取加密后的 API Key */
  getSetting(k: string): string | null {
    const row = this.db.prepare('SELECT v FROM setting WHERE k = ?').get(k) as { v: string } | undefined
    return row ? row.v : null
  }

  // ---------- 题目 CRUD ----------

  rawRows(): QuestionRow[] {
    return this.db.prepare('SELECT * FROM question').all() as QuestionRow[]
  }

  getRow(id: number): QuestionRow | null {
    const row = this.db.prepare('SELECT * FROM question WHERE id = ?').get(id) as QuestionRow | undefined
    return row ?? null
  }

  /** 单题视图（带标签），供 db:get 使用 */
  getView(id: number, now: number): QuestionView | null {
    const row = this.getRow(id)
    if (!row) return null
    const view = toView(row, now)
    this.fillTags([view])
    this.fillLeech([view])
    return view
  }

  // ---------- 标签（v1.2） ----------

  /**
   * 全部标签（只含至少关联一道题的，避免筛选下拉出现空标签）。
   * v1.8：默认只统计未归档题；archived = true 时只统计已归档题（归档视图的标签筛选）。
   */
  getTags(archived = false): TagInfo[] {
    if (!this.v2Ready) return []
    if (archived && !this.v6Ready) return []
    const where = this.v6Ready ? `WHERE q.archived_at IS ${archived ? 'NOT NULL' : 'NULL'}` : ''
    const join = this.v6Ready ? 'JOIN question q ON q.id = qt.question_id' : ''
    return this.db
      .prepare(
        `SELECT t.id AS id, t.name AS name, COUNT(qt.question_id) AS count
           FROM tag t JOIN question_tag qt ON qt.tag_id = t.id
           ${join}
           ${where}
          GROUP BY t.id
          ORDER BY t.name COLLATE NOCASE`
      )
      .all() as TagInfo[]
  }

  /**
   * 替换一道题的标签集合：先清空关联再插入（标签表本身不删，孤立的 tag 行不参与筛选）。
   * 名字先 trim、去空、截断到 TAG_MAX_LEN、按 NOCASE 去重。
   */
  private setQuestionTags(questionId: number, names?: string[]): void {
    if (!this.v2Ready) return // 升级未完成（备份失败）时降级：忽略标签写入，不阻塞录题
    const clean: string[] = []
    const seen = new Set<string>()
    for (const raw of names ?? []) {
      const name = truncateTag(raw)
      if (!name) continue
      const key = name.toLowerCase() // 与 UNIQUE COLLATE NOCASE 对齐
      if (seen.has(key)) continue
      seen.add(key)
      clean.push(name)
    }
    this.db.prepare('DELETE FROM question_tag WHERE question_id = ?').run(questionId)
    const insTag = this.db.prepare('INSERT OR IGNORE INTO tag (name) VALUES (?)')
    const selTag = this.db.prepare('SELECT id FROM tag WHERE name = ?')
    const insQT = this.db.prepare('INSERT OR IGNORE INTO question_tag (question_id, tag_id) VALUES (?, ?)')
    for (const name of clean) {
      insTag.run(name)
      const tag = selTag.get(name) as { id: number } | undefined
      if (tag) insQT.run(questionId, tag.id)
    }
  }

  /** 给一批视图补上 tags（一次查询全表关联，避免 IN 参数上限） */
  private fillTags(views: QuestionView[]): void {
    if (!this.v2Ready || views.length === 0) return
    const rows = this.db
      .prepare(
        `SELECT qt.question_id AS qid, t.name AS name
           FROM question_tag qt JOIN tag t ON t.id = qt.tag_id
          ORDER BY t.name COLLATE NOCASE`
      )
      .all() as { qid: number; name: string }[]
    const byId = new Map<number, string[]>()
    for (const r of rows) {
      const arr = byId.get(r.qid)
      if (arr) arr.push(r.name)
      else byId.set(r.qid, [r.name])
    }
    for (const v of views) v.tags = byId.get(v.id) ?? []
  }

  // ---------- v1.7 顽固题（Leech） ----------

  /**
   * 顽固题集合：最近 LEECH_WINDOW 次自评里 ≥LEECH_WRONG 次「不会」。
   * 只看 `leech_reset_at` 之后的记录（「重新学习」把判定从这里重新数）。
   * 用窗口函数一条 SQL 拿全部，避免逐题 N+1。
   */
  leechIds(): Set<number> {
    if (!this.v5Ready) return new Set()
    const rows = this.db
      .prepare(
        `WITH ranked AS (
           SELECT r.question_id AS qid,
                  r.rating AS rating,
                  ROW_NUMBER() OVER (
                    PARTITION BY r.question_id
                    ORDER BY r.reviewed_at DESC, r.id DESC
                  ) AS rn
             FROM review_log r
             JOIN question q ON q.id = r.question_id
            WHERE r.rating BETWEEN 1 AND 3
              AND r.reviewed_at > COALESCE(q.leech_reset_at, 0)
         )
         SELECT qid, COUNT(*) AS total,
                SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) AS wrong,
                MAX(CASE WHEN rn = 1 THEN rating ELSE 0 END) AS latest
           FROM ranked
          WHERE rn <= ?
          GROUP BY qid`
      )
      .all(LEECH_WINDOW) as { qid: number; total: number; wrong: number; latest: number }[]
    const out = new Set<number>()
    for (const r of rows) if (isLeechStats(r.total, r.wrong ?? 0, r.latest)) out.add(r.qid)
    return out
  }

  /** 给一批视图填 leech（与 fillTags 同风格：toView 本身不碰数据库） */
  fillLeech(views: QuestionView[]): void {
    if (views.length === 0) return
    const ids = this.leechIds()
    for (const v of views) v.leech = ids.has(v.id)
  }

  /**
   * v1.7「重新学习」：把这题当新题重来。
   * - s / d 回初始值（1.0 / 5.0），next_due = now（立刻可复习）
   * - leech_reset_at = now：之前的「不会」不再计入顽固判定
   * - n 不动（复习次数是历史统计，不是状态）
   */
  resetLeech(id: number, now: number): void {
    if (!this.v5Ready) throw new Error('数据库还没有升级到 v5，先重启应用完成迁移')
    const q = this.getRow(id)
    if (!q) throw new Error('题目不存在')
    this.db
      .prepare(
        'UPDATE question SET s = 1.0, d = 5.0, next_due = ?, leech_reset_at = ?, updated_at = ? WHERE id = ?'
      )
      .run(now, now, now, id)
  }

  // ---------- 列表（v1.2：LIKE 搜索 + 标签筛选，SQL 过滤后内存按 R 排序） ----------

  list(
    filter: 'all' | 'today' | 'overdue',
    q: string,
    now: number,
    tag?: string | null,
    archived = false
  ): QuestionView[] {
    const where: string[] = []
    const params: (string | number)[] = []

    // v1.8：归档题与正常题库彻底分开（迁移未完成时全部按未归档处理）
    if (this.v6Ready) {
      where.push(archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL')
    } else if (archived) {
      return []
    }

    if (!archived && filter === 'today') {
      where.push('n > 0 AND next_due IS NOT NULL AND next_due <= ?')
      params.push(now)
    } else if (!archived && filter === 'overdue') {
      where.push('n > 0 AND next_due IS NOT NULL AND next_due < ?')
      params.push(startOfToday(now))
    }

    if (tag) {
      where.push(
        `EXISTS (SELECT 1 FROM question_tag qt JOIN tag t ON t.id = qt.tag_id
                  WHERE qt.question_id = question.id AND t.name = ? COLLATE NOCASE)`
      )
      params.push(tag)
    }

    // v1.2 §3.2：空格分隔多个词，每个词都要命中至少一个字段（AND）；% 与 _ 按字面匹配
    const words = q.trim().split(/\s+/).filter(Boolean)
    for (const word of words) {
      const escaped = word.replace(/[\\%_]/g, (m) => '\\' + m)
      const like = `%${escaped}%`
      where.push(
        `(content LIKE ? ESCAPE '\\'
          OR answer LIKE ? ESCAPE '\\'
          OR analysis LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM question_tag qt JOIN tag t ON t.id = qt.tag_id
                      WHERE qt.question_id = question.id AND t.name LIKE ? ESCAPE '\\'))`
      )
      params.push(like, like, like, like)
    }

    const sql = `SELECT * FROM question ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`
    const rows = this.db.prepare(sql).all(...params) as QuestionRow[]
    const views = rows.map((r) => toView(r, now))
    this.fillTags(views)
    this.fillLeech(views)
    return views.sort(compareByR)
  }

  create(input: QuestionInput, now: number): number {
    const content = input.content.trim()
    if (!content) throw new Error('题目不能为空')
    const d = normalizeDifficulty(input.difficulty)
    const extraCols: string[] = []
    const extraArgs: (string | number)[] = []
    if (this.v3Ready) {
      extraCols.push('title_text', 'content_hash')
      extraArgs.push(titleTextOf(content), contentHash(content))
    }
    if (this.v4Ready) {
      extraCols.push('source')
      extraArgs.push('manual')
    }
    if (this.v7Ready) {
      extraCols.push('short_answer')
      extraArgs.push(input.shortAnswer ? 1 : 0)
    }
    const colSql = extraCols.length ? ', ' + extraCols.join(', ') : ''
    const valSql = extraArgs.length ? ', ' + extraArgs.map(() => '?').join(', ') : ''
    const tx = this.db.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO question (content, answer, analysis, n, s, d, last_reviewed_at, next_due, created_at, updated_at${colSql})
         VALUES (?, ?, ?, 0, 1.0, ?, NULL, NULL, ?, ?${valSql})`
      )
      const info = stmt.run(content, input.answer.trim(), input.analysis.trim(), d, now, now, ...extraArgs)
      const id = Number(info.lastInsertRowid)
      this.setQuestionTags(id, input.tags)
      return id
    })
    try {
      return tx()
    } catch (e) {
      if (isUniqueViolation(e)) throw new DuplicateQuestionError()
      throw e
    }
  }

  update(id: number, input: QuestionInput, now: number): void {
    const content = input.content.trim()
    if (!content) throw new Error('题目不能为空')
    let extra = this.v3Ready ? ', title_text = ?, content_hash = ?' : ''
    if (this.v7Ready) extra += ', short_answer = ?'
    const tx = this.db.transaction(() => {
      const args: (string | number)[] = [content, input.answer.trim(), input.analysis.trim(), now]
      if (this.v3Ready) args.push(titleTextOf(content), contentHash(content))
      if (this.v7Ready) args.push(input.shortAnswer ? 1 : 0)
      args.push(id)
      this.db
        .prepare(`UPDATE question SET content = ?, answer = ?, analysis = ?, updated_at = ?${extra} WHERE id = ?`)
        .run(...args)
      this.setQuestionTags(id, input.tags)
    })
    try {
      tx()
    } catch (e) {
      if (isUniqueViolation(e)) throw new DuplicateQuestionError()
      throw e
    }
  }

  /** 物理删除，日志与标签关联由 ON DELETE CASCADE 连带删除 */
  remove(id: number): void {
    this.db.prepare('DELETE FROM question WHERE id = ?').run(id)
  }

  // ---------- v1.8 归档 / 按标签批量操作 ----------

  /** 单题归档 / 取消归档。归档只是打时间戳，不删任何数据，随时可取消 */
  setArchived(id: number, archived: boolean, now: number): void {
    if (!this.v6Ready) throw new Error('数据库还没有升级到 v6，先重启应用完成迁移')
    const q = this.getRow(id)
    if (!q) throw new Error('题目不存在')
    this.db
      .prepare('UPDATE question SET archived_at = ?, updated_at = ? WHERE id = ?')
      .run(archived ? now : null, now, id)
  }

  /** 按标签批量归档（archived=false 则批量取消归档），返回改动题数 */
  archiveByTag(tag: string, archived: boolean, now: number): number {
    if (!this.v6Ready) throw new Error('数据库还没有升级到 v6，先重启应用完成迁移')
    const info = this.db
      .prepare(
        `UPDATE question
            SET archived_at = ?, updated_at = ?
          WHERE archived_at IS ${archived ? 'NULL' : 'NOT NULL'}
            AND id IN (
              SELECT qt.question_id FROM question_tag qt JOIN tag t ON t.id = qt.tag_id
               WHERE t.name = ? COLLATE NOCASE
            )`
      )
      .run(archived ? now : null, now, tag)
    return Number(info.changes)
  }

  /** 按标签批量物理删除（含复习记录与标签关联，事务内一次删完），返回删除题数 */
  removeByTag(tag: string): number {
    const tx = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `DELETE FROM question
            WHERE id IN (
              SELECT qt.question_id FROM question_tag qt JOIN tag t ON t.id = qt.tag_id
               WHERE t.name = ? COLLATE NOCASE
            )`
        )
        .run(tag)
      return Number(info.changes)
    })
    return tx()
  }

  // ---------- 复习 ----------

  /** 一次自评：更新 question + 写 review_log（同一事务） */
  rate(id: number, rating: Rating, retention: number, now: number): void {
    const q = this.getRow(id)
    if (!q) throw new Error('题目不存在')

    const state = q.n > 0 && q.last_reviewed_at != null ? { s: q.s, d: q.d } : null
    const deltaDays = q.last_reviewed_at != null ? Math.max(0, (now - q.last_reviewed_at) / DAY) : 0
    const res = calculateNextReview(state, deltaDays, rating, retention)
    const nextDue = now + res.tNext * DAY

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE question
              SET n = n + 1, s = ?, d = ?, last_reviewed_at = ?, next_due = ?, updated_at = ?
            WHERE id = ?`
        )
        .run(res.s, res.d, now, nextDue, now, id)
      this.db
        .prepare(
          `INSERT INTO review_log (question_id, reviewed_at, rating, r_before, s_after, d_after)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(id, now, rating, res.rBefore, res.s, res.d)
    })
    tx()
  }

  /** Esc 跳过：只写一行 rating = 0，不改 question 的任何状态 */
  logSkip(id: number, now: number): void {
    this.logOnly(id, now, 0)
  }

  /** 稍后（v1.1.1）：只写一行 rating = −1，不改 question 的任何状态。
   *  0 = 我现在不想学（改产品），−1 = 我现在不方便（改时机）——两类信号不能混。 */
  logSnooze(id: number, now: number): void {
    this.logOnly(id, now, -1)
  }

  private logOnly(id: number, now: number, rating: number): void {
    const q = this.getRow(id)
    if (!q) return
    this.db
      .prepare(
        `INSERT INTO review_log (question_id, reviewed_at, rating, r_before, s_after, d_after)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, now, rating, q.n > 0 ? calculateRForLog(q, now) : R_NEW, q.s, q.d)
  }

  // ---------- 统计口径 ----------

  totals(now: number): { total: number; pending: number; archived: number } {
    // v1.8：total / pending 只统计未归档题；archived 单独给出（已归档视图的计数）
    const active = this.v6Ready ? 'archived_at IS NULL' : '1 = 1'
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM question WHERE ${active}`).get() as { c: number }).c
    const pending = (
      this.db
        .prepare(`SELECT COUNT(*) c FROM question WHERE n > 0 AND next_due IS NOT NULL AND next_due <= ? AND ${active}`)
        .get(now) as { c: number }
    ).c
    const archived = this.v6Ready
      ? (this.db.prepare('SELECT COUNT(*) c FROM question WHERE archived_at IS NOT NULL').get() as { c: number }).c
      : 0
    return { total, pending, archived }
  }

  // ---------- 导入 ----------

  /**
   * v1.3 预览判重：给定一批指纹，返回库里已存在的那些（分批 IN，避开参数上限）。
   * 只用于预览灰显；真正入库时 importItems 会再判一次。
   */
  findExistingHashes(hashes: string[]): Set<string> {
    const out = new Set<string>()
    if (!this.v3Ready || hashes.length === 0) return out
    const uniq = Array.from(new Set(hashes))
    const CHUNK = 400
    for (let i = 0; i < uniq.length; i += CHUNK) {
      const part = uniq.slice(i, i + CHUNK)
      const marks = part.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT content_hash AS h FROM question WHERE content_hash IN (${marks})`)
        .all(...part) as { h: string }[]
      for (const r of rows) out.add(r.h)
    }
    return out
  }

  /**
   * v1.3 入库：整次导入一个事务（任一条数据库错误 → 全部回滚）。
   * 事务内按 content_hash 再判一次重 —— 预览之后题库可能被另一窗口改过。
   */
  importItems(items: ImportCommitItem[], now: number): ImportResult {
    let inserted = 0
    let skipped = 0
    let failed = 0

    const baseCols = this.v3Ready ? ', title_text, content_hash' : ''
    const baseVals = this.v3Ready ? ', ?, ?' : ''
    const srcCol = this.v4Ready ? ', source' : ''
    const srcVal = this.v4Ready ? ', ?' : ''
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO question (content, answer, analysis, n, s, d, last_reviewed_at, next_due, created_at, updated_at${baseCols}${srcCol})
       VALUES (?, ?, ?, 0, 1.0, ?, NULL, NULL, ?, ?${baseVals}${srcVal})`
    )
    const exists = this.v3Ready ? this.db.prepare('SELECT 1 FROM question WHERE content_hash = ?') : null

    const tx = this.db.transaction((): ImportResult => {
      for (const it of items) {
        const content = it.content.trim()
        if (!content) {
          failed++
          continue
        }
        if (exists && it.contentHash && exists.get(it.contentHash)) {
          skipped++
          continue
        }
        const args: (string | number)[] = [
          content,
          it.answer.trim(),
          it.analysis.trim(),
          normalizeDifficulty(it.difficulty),
          now,
          now
        ]
        if (this.v3Ready) args.push(it.titleText || titleTextOf(content), it.contentHash || contentHash(content))
        if (this.v4Ready) args.push(it.source ?? 'import')
        const info = ins.run(...args)
        if (info.changes > 0) {
          this.setQuestionTags(Number(info.lastInsertRowid), it.tags)
          inserted++
        } else {
          skipped++ // 唯一索引兜底命中（并发写入 / 哈希碰撞）
        }
      }
      return { inserted, skipped, failed }
    })
    return tx()
  }

  /**
   * v1.x 兼容入口：吃原始 Markdown 文本，内部解析后走 importItems。
   * v1.3 的预览流程不经过这里（主进程已经解析过了），保留它给旧调用方与测试。
   */
  importFiles(files: ImportFile[], now: number): ImportResult {
    const items: ImportCommitItem[] = []
    let failed = 0
    for (const f of files) {
      let parsed: ReturnType<typeof parseDocument>
      try {
        parsed = parseDocument(f.text, f.name)
      } catch {
        failed++
        continue
      }
      for (const p of parsed) {
        const content = p.content.trim()
        if (!content) {
          failed++
          continue
        }
        items.push({
          content,
          answer: p.answer,
          analysis: p.analysis,
          tags: p.tags,
          difficulty: p.difficulty,
          contentHash: contentHash(content),
          titleText: titleTextOf(content)
        })
      }
    }
    const r = this.importItems(items, now)
    return { inserted: r.inserted, skipped: r.skipped, failed: r.failed + failed }
  }

  // ---------- 备份 ----------

  async backup(dest: string): Promise<void> {
    await this.db.backup(dest)
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      /* ignore */
    }
  }
}

function isUniqueViolation(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  return /UNIQUE constraint failed/i.test(msg)
}

function calculateRForLog(q: QuestionRow, now: number): number {
  const deltaDays = q.last_reviewed_at != null ? Math.max(0, (now - q.last_reviewed_at) / DAY) : 0
  if (deltaDays <= 0) return 1
  return Math.pow(1 + deltaDays / (9 * q.s), -1)
}
