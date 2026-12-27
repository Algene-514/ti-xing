// 核心逻辑端到端测试：真实 SQLite + 真实调度，跑在 Electron 的 Node 环境里（原生模块 ABI 130）
// 运行：npm run test:core   （内部会设置 ELECTRON_RUN_AS_NODE）
const assert = require('node:assert/strict')
const { existsSync, mkdirSync, mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')

// 本机隔离环境的 TEMP 目录不可写（mkdtemp 会 EPERM），所以统一用项目内的 tmp/tests
const TEST_ROOT = join(__dirname, '..', 'tmp', 'tests')
mkdirSync(TEST_ROOT, { recursive: true })

const { Store, DuplicateQuestionError } = require('../tmp/testbuild/db.js')
const { pickCandidates } = require('../tmp/testbuild/scheduler.js')
const { contentHash } = require('../tmp/testbuild/hash.js')
const {
  INTERVAL_MIN,
  INTERVAL_MAX,
  RETENTION_MIN,
  RETENTION_MAX,
  isValidInterval,
  isValidRetention,
  normalizeSettings
} = require('../tmp/testbuild/settings.js')

const DAY = 86_400_000
const HOUR = 3_600_000

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}`)
    throw e
  }
}

function fresh() {
  const dir = mkdtempSync(join(TEST_ROOT, 'case-'))
  const store = new Store(join(dir, 't.db'))
  return { store, dir }
}

const mk = (store, content, answer = '') => store.create({ content, answer, analysis: '' }, Date.now())

console.log('核心逻辑断言（真实 SQLite）')

test('空库：候选为空且原因为 empty', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const r = pickCandidates(store.inner(), now, 5)
  assert.deepEqual(r.items, [])
  assert.equal(r.reason, 'empty')
  assert.equal(store.totals(now).total, 0)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('A 池为空时新题可用满 K：建 3 道题全部进候选', () => {
  const { store, dir } = fresh()
  for (let i = 1; i <= 3; i++) mk(store, `题目 ${i}`)
  const r = pickCandidates(store.inner(), Date.now(), 5)
  assert.equal(r.items.length, 3)
  assert.equal(store.totals(Date.now()).total, 3)
  assert.equal(store.totals(Date.now()).pending, 0)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('答对：n+1、S 增长、next_due 落在 2~4 天后、写一条 rating=3 日志', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const id = mk(store, '极限')
  store.rate(id, 3, 0.85, now)
  const row = store.getRow(id)
  assert.equal(row.n, 1)
  assert.ok(row.s > 1, `S 应大于 1，实际 ${row.s}`)
  assert.ok(row.last_reviewed_at === now)
  const gap = row.next_due - now
  assert.ok(gap > 2 * DAY && gap < 4 * DAY, `间隔应在 2~4 天，实际 ${(gap / DAY).toFixed(2)} 天`)
  const logs = store.inner().prepare('SELECT rating, r_before, s_after, d_after FROM review_log').all()
  assert.equal(logs.length, 1)
  assert.equal(logs[0].rating, 3)
  assert.equal(logs[0].r_before, 0.9) // 新题用 R_NEW
  assert.ok(logs[0].s_after > 1 && logs[0].d_after === 4.9)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('答"不会"：间隔被压到 6 小时内，S 减半，D 增加', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const id = mk(store, '积分')
  store.rate(id, 3, 0.85, now) // 先建立状态
  const before = store.getRow(id)
  store.rate(id, 1, 0.85, now + 1000)
  const after = store.getRow(id)
  assert.ok(after.s <= before.s)
  assert.ok(after.d > before.d)
  const gap = after.next_due - (now + 1000)
  assert.ok(gap <= 0.25 * DAY + 1000, `间隔应 ≤ 6 小时，实际 ${(gap / HOUR).toFixed(1)} 小时`)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('每日上限（v1.8）：当天答满 2 次仍可进候选，只标记 cappedIds 提醒', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const id = mk(store, '每日上限')
  store.rate(id, 3, 0.85, now)
  store.rate(id, 3, 0.85, now)
  // 强制到期，确认它仍会弹出来（不再被"当日次数"拦死）
  store.inner().prepare('UPDATE question SET next_due = ? WHERE id = ?').run(now - HOUR, id)
  const r = pickCandidates(store.inner(), now, 5)
  assert.equal(r.items.length, 1, '到上限也要放它进来，只提醒不拦截')
  assert.equal(r.reason, undefined, '不再返回 capped 空结果')
  assert.deepEqual(r.cappedIds, [id], '标记为已到当日上限')
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('每日上限（v1.8）：未到上限的题排在已达上限的题前面', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const capped = mk(store, '已到上限')
  store.rate(capped, 3, 0.85, now)
  store.rate(capped, 3, 0.85, now)
  const freshId = mk(store, '还没到上限')
  store.rate(freshId, 3, 0.85, now)
  store.inner().prepare('UPDATE question SET next_due = ? WHERE id IN (?, ?)').run(now - HOUR, capped, freshId)
  const r = pickCandidates(store.inner(), now, 5)
  assert.deepEqual(r.items.map((x) => x.id), [freshId, capped], '先做还没到上限的题')
  assert.deepEqual(r.cappedIds, [capped])
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('新题配额：有旧题到期时，本批新题不超过 2 道', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const oldId = mk(store, '旧题')
  // 伪造成已复习且到期
  store.inner()
    .prepare('UPDATE question SET n = 3, s = 2, d = 5, last_reviewed_at = ?, next_due = ? WHERE id = ?')
    .run(now - 2 * DAY, now - DAY, oldId)
  for (let i = 1; i <= 5; i++) mk(store, `新题 ${i}`)
  const r = pickCandidates(store.inner(), now, 5)
  assert.equal(r.items.length, 3, '应为 1 道旧题 + 2 道新题')
  assert.equal(r.items[0].id, oldId, '旧题应排在最前（R 升序）')
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('状态：新题 / 今日到期 / 已逾期 / 未到期', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const today0 = new Date(now)
  today0.setHours(0, 0, 0, 0)
  const newId = mk(store, '新')
  const todayId = mk(store, '今日')
  const overdueId = mk(store, '逾期')
  const laterId = mk(store, '未到期')
  const upd = store.inner().prepare('UPDATE question SET n = 1, s = 2, last_reviewed_at = ? WHERE id = ?')
  upd.run(now - 2 * DAY, todayId)
  store.inner().prepare('UPDATE question SET next_due = ? WHERE id = ?').run(now - 1000, todayId)
  upd.run(now - 5 * DAY, overdueId)
  store.inner().prepare('UPDATE question SET next_due = ? WHERE id = ?').run(today0.getTime() - DAY, overdueId)
  upd.run(now - 1 * DAY, laterId)
  store.inner().prepare('UPDATE question SET next_due = ? WHERE id = ?').run(now + 3 * DAY, laterId)

  const all = new Map(store.list('all', '', now).map((v) => [v.id, v.status]))
  assert.equal(all.get(newId), '新题')
  assert.equal(all.get(todayId), '今日到期')
  assert.equal(all.get(overdueId), '已逾期')
  assert.equal(all.get(laterId), '未到期')

  // 筛选口径：today = 已逾期 ∪ 今日到期
  const today = store.list('today', '', now).map((v) => v.id).sort()
  assert.deepEqual(today, [todayId, overdueId].sort())
  const overdue = store.list('overdue', '', now).map((v) => v.id)
  assert.deepEqual(overdue, [overdueId])
  assert.equal(store.totals(now).pending, 2)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('删除题目：review_log 级联清空，无孤儿行', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const id = mk(store, '要删的题')
  store.rate(id, 3, 0.85, now)
  store.remove(id)
  const logs = store.inner().prepare('SELECT COUNT(*) c FROM review_log').get().c
  assert.equal(logs, 0)
  assert.equal(store.totals(now).total, 0)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('导入：同一内容第二次被唯一索引挡掉（skipped）', () => {
  const { store, dir } = fresh()
  const md = '# 题目\n求 1+1\n# 答案\n2'
  const first = store.importFiles([{ name: 'a.md', text: md }], Date.now())
  assert.equal(first.inserted, 1)
  assert.equal(first.skipped, 0)
  const second = store.importFiles([{ name: 'a.md', text: md }], Date.now())
  assert.equal(second.inserted, 0)
  assert.equal(second.skipped, 1)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('新建重复题目：抛 DUPLICATE', () => {
  const { store, dir } = fresh()
  mk(store, '同一道题')
  assert.throws(() => mk(store, '同一道题'), (e) => e instanceof DuplicateQuestionError)
  assert.throws(() => mk(store, '  同一道题  '), (e) => e instanceof DuplicateQuestionError, 'trim 后也应视为重复')
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('Esc 跳过：只写 rating=0 日志，题目状态完全不变', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const id = mk(store, '跳过')
  const before = store.getRow(id)
  store.logSkip(id, now)
  const after = store.getRow(id)
  assert.equal(after.n, before.n)
  assert.equal(after.s, before.s)
  assert.equal(after.d, before.d)
  assert.equal(after.next_due, before.next_due)
  const log = store.inner().prepare('SELECT rating FROM review_log').get()
  assert.equal(log.rating, 0)
  // 跳过不计入当日次数：仍能进候选
  const r = pickCandidates(store.inner(), now, 5)
  assert.equal(r.items.length, 1)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('稍后：只写 rating=-1 日志，状态不变，不消耗当日次数', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const id = mk(store, '稍后')
  const before = store.getRow(id)
  store.logSnooze(id, now)
  const after = store.getRow(id)
  assert.equal(after.n, before.n)
  assert.equal(after.s, before.s)
  assert.equal(after.d, before.d)
  assert.equal(after.next_due, before.next_due)
  const log = store.inner().prepare('SELECT rating FROM review_log').get()
  assert.equal(log.rating, -1, '稍后必须记 -1，不能和 Esc 的 0 混')
  const r = pickCandidates(store.inner(), now, 5)
  assert.equal(r.items.length, 1, '稍后不应消耗当日次数')
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('度量四类计数：真答 1–3、Esc 0、稍后 -1 互不污染', () => {
  const { store, dir } = fresh()
  const now = Date.now()
  const a = mk(store, '真答')
  const b = mk(store, 'Esc')
  const c = mk(store, '稍后')
  store.rate(a, 3, 0.85, now)
  store.logSkip(b, now)
  store.logSnooze(c, now)
  const count = (sql) => store.inner().prepare(sql).get().c
  assert.equal(count('SELECT COUNT(*) c FROM review_log WHERE rating BETWEEN 1 AND 3'), 1)
  assert.equal(count('SELECT COUNT(*) c FROM review_log WHERE rating = 0'), 1)
  assert.equal(count('SELECT COUNT(*) c FROM review_log WHERE rating = -1'), 1)
  assert.equal(count('SELECT COUNT(*) c FROM review_log'), 3)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('间隔上限：连续到期答对 8 次，任何一次 next_due 都不超过 180 天', () => {
  const { store, dir } = fresh()
  const id = mk(store, '长间隔')
  let at = Date.now()
  for (let i = 0; i < 8; i++) {
    store.rate(id, 3, 0.85, at)
    const row = store.getRow(id)
    const gap = (row.next_due - at) / DAY
    assert.ok(gap <= 180 + 1e-6, `第 ${i + 1} 次间隔 ${gap.toFixed(1)} 天超过 180`)
    at = row.next_due
  }
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('设置持久化：改题量/间隔后重新打开仍是新值', () => {
  const { store, dir } = fresh()
  store.setSetting('batch_size', '10')
  store.setSetting('interval_min', '60')
  store.setSetting('enabled', '0')
  store.close()
  const reopened = new Store(join(dir, 't.db'))
  const s = reopened.getSettings()
  assert.equal(s.batchSize, 10)
  assert.equal(s.intervalMin, 60)
  assert.equal(s.enabled, false)
  assert.equal(s.retention, 0.85)
  assert.equal(s.autostart, true)
  reopened.close()
  rmSync(dir, { recursive: true, force: true })
})

// ---------- v1.2：标签 / 搜索 / 迁移 ----------

test('v1.2 标签：保存去重、截断 12 字、更新替换、清空后筛选列表消失', () => {
  const { store, dir } = fresh()
  store.migrateToV2()
  const now = Date.now()
  const id = store.create(
    { content: '极限', answer: '1', analysis: '', tags: ['高数', '高数', '极限', '超长的标签名超过十二个字符', 'C语言'] },
    now
  )
  const v = store.getView(id, now)
  assert.deepEqual(v.tags.slice().sort(), ['C语言', '极限', '高数', '超长的标签名超过十二个字'].slice().sort(), `实际: ${v.tags.join(',')}`)
  assert.equal(store.getTags().length, 4)

  // 更新为两个标签：旧关联被替换
  store.update(id, { content: '极限', answer: '1', analysis: '', tags: ['高数', '英语'] }, now)
  assert.deepEqual(store.getView(id, now).tags.slice().sort(), ['英语', '高数'].slice().sort())

  // 清空标签：关联消失、题目保留；count=0 的标签不再出现在筛选列表
  store.update(id, { content: '极限', answer: '1', analysis: '', tags: [] }, now)
  assert.deepEqual(store.getView(id, now).tags, [])
  assert.equal(store.getTags().length, 0)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('v1.2 标签：按标签单选筛选 + 删除题目级联清理关联', () => {
  const { store, dir } = fresh()
  store.migrateToV2()
  const now = Date.now()
  const a = store.create({ content: 'A', answer: '', analysis: '', tags: ['高数'] }, now)
  store.create({ content: 'B', answer: '', analysis: '', tags: ['英语'] }, now)
  assert.equal(store.list('all', '', now, '高数').length, 1)
  assert.equal(store.list('all', '', now, null).length, 2)
  store.remove(a)
  const orphans = store.inner().prepare('SELECT COUNT(*) c FROM question_tag WHERE question_id = ?').get(a).c
  assert.equal(orphans, 0)
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('v1.2 搜索：多词 AND、标签名命中、% 与 _ 按字面匹配', () => {
  const { store, dir } = fresh()
  store.migrateToV2()
  const now = Date.now()
  store.create({ content: '求极限 sinx/x', answer: '1', analysis: '洛必达', tags: ['高数'] }, now)
  store.create({ content: '英语阅读 T2P3', answer: '', analysis: '', tags: ['英语'] }, now)
  store.create({ content: 'C语言 指针 100%', answer: '', analysis: '', tags: ['编程'] }, now)
  store.create({ content: 'a_b 下划线', answer: '', analysis: '', tags: [] }, now)
  assert.equal(store.list('all', '洛必达', now).length, 1)
  assert.equal(store.list('all', '极限 洛必达', now).length, 1) // 两个词都命中同一题
  assert.equal(store.list('all', '极限 英语', now).length, 0) // AND：没有题同时命中
  assert.equal(store.list('all', '高数', now).length, 1) // 标签名命中
  assert.equal(store.list('all', '100%', now).length, 1) // % 按字面
  assert.equal(store.list('all', '%', now).length, 1) // 只有含字面 % 的那道题
  assert.equal(store.list('all', 'a_b', now).length, 1) // _ 按字面
  assert.equal(store.list('all', 'aXb', now).length, 0) // _ 不作通配符
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

async function testAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}`)
    throw e
  }
}

;(async () => {
  await testAsync('v1.2 迁移：备份可打开、升到 2、重复启动不重复迁移', async () => {
    const { store, dir } = fresh()
    assert.equal(store.getUserVersion(), 1)

    const backupPath = join(dir, 'backup.db')
    await store.backup(backupPath)
    assert.ok(existsSync(backupPath), '备份文件应存在')
    const Bak = require('better-sqlite3')
    const bak = new Bak(backupPath)
    assert.equal(bak.prepare('SELECT COUNT(*) c FROM question').get().c, 0)
    bak.close()

    store.migrateToV2()
    assert.equal(store.getUserVersion(), 2)
    store.close()

    const reopened = new Store(join(dir, 't.db'))
    assert.equal(reopened.getUserVersion(), 2, '重复打开不应回退版本')
    assert.equal(reopened.getTags().length, 0)
    reopened.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await testAsync('v1.2 迁移：备份失败时中止，user_version 保持 1', async () => {
    const { store, dir } = fresh()
    await assert.rejects(() => store.backup(join(dir, 'no-such-dir', 'x.db')))
    assert.equal(store.getUserVersion(), 1)
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // ===== v1.2.1：间隔 / 保持率自定义的范围校验 =====
  test('v1.2.1 间隔：10–240 整数合法，越界与小数非法', () => {
    assert.ok(isValidInterval(INTERVAL_MIN))
    assert.ok(isValidInterval(INTERVAL_MAX))
    assert.ok(isValidInterval(45))
    assert.ok(!isValidInterval(INTERVAL_MIN - 1))
    assert.ok(!isValidInterval(INTERVAL_MAX + 1))
    assert.ok(!isValidInterval(90.5))
    assert.ok(!isValidInterval(Number.NaN))
  })

  test('v1.2.1 保持率：0.60–0.99 合法，越界非法', () => {
    assert.ok(isValidRetention(RETENTION_MIN))
    assert.ok(isValidRetention(RETENTION_MAX))
    assert.ok(isValidRetention(0.875))
    assert.ok(!isValidRetention(0.599))
    assert.ok(!isValidRetention(1))
    assert.ok(!isValidRetention(Number.NaN))
  })

  test('v1.2.1 越界设置回退为当前值，合法值保留且不影响其他字段', () => {
    const cur = {
      enabled: true,
      intervalMin: 90,
      batchSize: 5,
      retention: 0.85,
      autostart: false,
      dndEnabled: false,
      dndStart: '22:00',
      dndEnd: '08:00',
      prenudgeSeconds: 3
    }
    const bad = normalizeSettings({ intervalMin: 500, retention: 0.3 }, cur)
    assert.equal(bad.intervalMin, 90)
    assert.equal(bad.retention, 0.85)
    assert.equal(bad.enabled, true)
    const good = normalizeSettings({ intervalMin: 45, retention: 0.92 }, cur)
    assert.equal(good.intervalMin, 45)
    assert.equal(good.retention, 0.92)
  })

  // ===== v1.3：迁移 2→3 / 去重口径 / 入库二次判重 =====

  test('v1.3 迁移：加列 + 回填 + 版本 3，旧全文唯一索引下线', () => {
    const { store, dir } = fresh()
    const now = Date.now()
    // 迁移前（v1）先塞两道老题：它们的 title_text / content_hash 只能是回填来的
    store.create({ content: '**求** 1+1', answer: '2', analysis: '' }, now)
    store.create({ content: '求极限 sinx/x', answer: '1', analysis: '洛必达' }, now)
    store.migrateToV2()
    assert.equal(store.getUserVersion(), 2)

    const r = store.migrateToV3()
    assert.equal(r.uniqueIndex, true)
    assert.equal(store.getUserVersion(), 3)

    const rows = store.inner().prepare('SELECT content, title_text, content_hash FROM question ORDER BY id').all()
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.ok(row.title_text, `title_text 应已回填: ${row.content}`)
      assert.ok(row.content_hash, `content_hash 应已回填: ${row.content}`)
      // 回填必须与新导入同一口径（对纯文本求哈希，不是 Markdown 原文）
      assert.equal(row.content_hash, contentHash(row.content), `回填口径与新导入不一致: ${row.content}`)
    }
    assert.equal(rows[0].title_text, '求 1+1', 'title_text 应剥掉 Markdown 标记')

    // 索引：旧的下线、新的建上
    const idx = store.inner().prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='question'").all()
    const names = idx.map((i) => i.name)
    assert.ok(!names.includes('idx_question_content'), '旧全文唯一索引必须被删掉')
    assert.ok(names.includes('idx_question_hash'), '新哈希索引应存在')

    store.close()
    const reopened = new Store(join(dir, 't.db'))
    assert.equal(reopened.getUserVersion(), 3, '重新打开不应回退版本')
    reopened.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.3 迁移幂等：重跑不覆盖已回填的 title_text', () => {
    const { store, dir } = fresh()
    const now = Date.now()
    const id = store.create({ content: '原题干', answer: '', analysis: '' }, now)
    store.migrateToV2()
    store.migrateToV3()
    // 模拟用户后来手改过标题 / 或者版本已升级但回填未覆盖
    store.inner().prepare('UPDATE question SET title_text = ? WHERE id = ?').run('人工标题', id)
    store.migrateToV3() // 再跑一次
    const row = store.inner().prepare('SELECT title_text FROM question WHERE id = ?').get(id)
    assert.equal(row.title_text, '人工标题', '非 NULL 的行不该被重新回填')
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.3 导入：创建时写入 title_text / content_hash 与 difficulty', () => {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    const now = Date.now()
    const id = store.create({ content: '**求** 1+1', answer: '2', analysis: '', difficulty: 3 }, now)
    const row = store.getRow(id)
    assert.equal(row.title_text, '求 1+1')
    assert.equal(row.content_hash, contentHash('**求** 1+1'))
    assert.equal(row.content_hash, contentHash('求 1+1'), '标记不同、纯文本相同 → 同一指纹')
    assert.equal(row.d, 3, 'difficulty 决定新题 D 初始值')
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.3 导入：预览判重 findExistingHashes 命中已库题', () => {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    const now = Date.now()
    store.create({ content: '已有题', answer: '', analysis: '' }, now)
    const hit = store.findExistingHashes([contentHash('已有题'), contentHash('新题')])
    assert.equal(hit.size, 1)
    assert.ok(hit.has(contentHash('已有题')))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.3 导入：预览到提交之间被插了同题 → 入库二次判定拦下', () => {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    const now = Date.now()
    const item = {
      content: '并发题',
      answer: 'A',
      analysis: '',
      tags: [],
      difficulty: 5,
      contentHash: contentHash('并发题'),
      titleText: '并发题'
    }
    const first = store.importItems([item], now)
    assert.equal(first.inserted, 1)
    // 模拟「预览时库里还没有，提交时已经有了」
    const second = store.importItems([item], now)
    assert.equal(second.inserted, 0)
    assert.equal(second.skipped, 1)
    assert.equal(store.totals(now).total, 1)
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.3 导入：frontmatter 标签与难度随题入库', () => {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    const now = Date.now()
    const md = '---\ntags: [高数, 极限]\ndifficulty: 7\n---\n# 题目\n求极限\n# 答案\n1'
    const r = store.importFiles([{ name: 'a.md', text: md }], now)
    assert.equal(r.inserted, 1)
    const row = store.inner().prepare('SELECT d, title_text FROM question').get()
    assert.equal(row.d, 7)
    assert.equal(row.title_text, '求极限')
    const tags = store.getTags().map((t) => t.name).sort()
    assert.deepEqual(tags, ['极限', '高数'].sort())
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.3 去重：同一道题换 Markdown 写法再导入 → 跳过', () => {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    const now = Date.now()
    assert.equal(store.importFiles([{ name: 'a.md', text: '# 题目\n求 1+1\n# 答案\n2' }], now).inserted, 1)
    // 粗体 / 换行 / 图片引用的写法差异不该造出第二道题
    const again = store.importFiles([{ name: 'b.md', text: '# 题目\n**求** 1+1  \n\n# 答案\n2' }], now)
    assert.equal(again.inserted, 0)
    assert.equal(again.skipped, 1)
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // ===== v1.4：迁移 3→4（source 列）/ 来源标记 =====

  test('v1.4 迁移：加 source 列，老题一律标 manual，可重复调用', () => {
    const { store, dir } = fresh()
    const now = Date.now()
    store.create({ content: '迁移前的老题', answer: '', analysis: '' }, now)
    store.migrateToV2()
    store.migrateToV3()
    store.migrateToV4()
    assert.equal(store.getUserVersion(), 4)
    assert.equal(store.isV4Ready(), true)

    const row = store.inner().prepare('SELECT source FROM question WHERE content = ?').get('迁移前的老题')
    assert.equal(row.source, 'manual', '老数据没有来源信息，一律视为手录')

    store.migrateToV4() // 幂等：不抛错、不回退版本
    assert.equal(store.getUserVersion(), 4)

    store.close()
    const reopened = new Store(join(dir, 't.db'))
    assert.equal(reopened.getUserVersion(), 4, '重新打开不回退')
    reopened.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.4 来源标记：手录 manual / 导入 import / AI ai 互不混淆', () => {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    store.migrateToV4()
    const now = Date.now()

    store.create({ content: '手录的题', answer: '', analysis: '' }, now)
    store.importFiles([{ name: 'a.md', text: '# 题目\n导入的题\n# 答案\nA' }], now)
    store.importItems(
      [
        {
          content: 'AI 出的题',
          answer: 'A',
          analysis: '',
          tags: [],
          difficulty: 5,
          contentHash: contentHash('AI 出的题'),
          titleText: 'AI 出的题',
          source: 'ai'
        }
      ],
      now
    )

    const rows = store.inner().prepare('SELECT content, source FROM question ORDER BY id').all()
    const map = new Map(rows.map((r) => [r.content, r.source]))
    assert.equal(map.get('手录的题'), 'manual')
    assert.equal(map.get('导入的题'), 'import')
    assert.equal(map.get('AI 出的题'), 'ai')

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.4 设置：AI 出题三项可持久化，Key 不出现在 Settings 里', () => {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    store.migrateToV4()
    store.setSetting('llm_base_url', 'http://127.0.0.1:11434/v1')
    store.setSetting('llm_model', 'qwen2.5')
    store.setSetting('llm_count', '3')
    store.setSetting('llm_key_enc', 'BASE64CIPHER')

    const s = store.getSettings()
    assert.equal(s.llmBaseUrl, 'http://127.0.0.1:11434/v1')
    assert.equal(s.llmModel, 'qwen2.5')
    assert.equal(s.llmCount, 3)
    assert.equal(Object.prototype.hasOwnProperty.call(s, 'llmKey'), false, 'Key 不该出现在 Settings 里')
    assert.equal(store.getSetting('llm_key_enc'), 'BASE64CIPHER')

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // ===== v1.7：迁移 4→5 / 顽固题（Leech）判定 / 重新学习 / 调度 =====

  /** 建库并把版本推到 5 */
  function freshV5() {
    const { store, dir } = fresh()
    store.migrateToV2()
    store.migrateToV3()
    store.migrateToV4()
    store.migrateToV5()
    return { store, dir }
  }

  /** 连续若干次「不会」 */
  function failTimes(store, id, times, startAt) {
    let now = startAt
    for (let i = 0; i < times; i++) {
      now += 1000
      store.rate(id, 1, 0.85, now)
    }
    return now
  }

  test('v1.7 迁移：加 leech_reset_at 列（默认 0），可重复调用，重开不回退', () => {
    const { store, dir } = fresh()
    const now = Date.now()
    store.create({ content: '迁移前的老题', answer: '', analysis: '' }, now)
    store.migrateToV2()
    store.migrateToV3()
    store.migrateToV4()
    store.migrateToV5()
    assert.equal(store.getUserVersion(), 5)
    assert.equal(store.isV5Ready(), true)

    const row = store.inner().prepare('SELECT leech_reset_at FROM question WHERE content = ?').get('迁移前的老题')
    assert.equal(row.leech_reset_at, 0, '从没重置过 = 0，全部历史都计入判定')

    store.migrateToV5() // 幂等
    assert.equal(store.getUserVersion(), 5)

    store.close()
    const reopened = new Store(join(dir, 't.db'))
    assert.equal(reopened.getUserVersion(), 5, '重新打开不回退')
    assert.equal(reopened.isV5Ready(), true)
    reopened.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.7 判定：最近 6 次里 4 次不会才算顽固；最近一次答对就立刻解除', () => {
    const { store, dir } = freshV5()
    const base = Date.now()
    const id = store.create({ content: '顽固题', answer: 'A', analysis: '' }, base)

    let now = failTimes(store, id, 3, base)
    assert.equal(store.leechIds().has(id), false, '3 次还不够（样本 < 4）')

    now += 1000
    store.rate(id, 1, 0.85, now)
    assert.equal(store.leechIds().has(id), true, '4 次全是「不会」→ 顽固')

    now += 1000
    store.rate(id, 3, 0.85, now)
    assert.equal(store.leechIds().has(id), false, '最近一次答对 → 立刻解除（4/5 也不会被标）')

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.7 判定：中间夹一次「模糊」不打断（真实轨迹 1,1,2,1,3,1）', () => {
    // 这条是 2026-12-05 用用户真实数据校准出来的：
    // 旧口径"连续 4 次全 1"在真实使用里一道都触发不了，因为轨迹里常夹 2。
    const { store, dir } = freshV5()
    const base = Date.now()

    const leechy = store.create({ content: 'penalty 形状', answer: '', analysis: '' }, base)
    let t = base
    for (const r of [1, 1, 3, 1, 2, 1, 1, 1].reverse()) {
      t += 1000
      store.rate(leechy, r, 0.85, t)
    }
    // 最近 6 次（新→旧）= 1,1,3,1,2,1 → 4 个 1 且最近是 1
    assert.equal(store.leechIds().has(leechy), true, '夹着模糊也算顽固（4/6）')

    const ok = store.create({ content: 'residual 形状', answer: '', analysis: '' }, base)
    let t2 = base
    for (const r of [3, 3, 1, 3, 3, 1].reverse()) {
      t2 += 1000
      store.rate(ok, r, 0.85, t2)
    }
    // 最近 6 次 = 1,3,3,1,3,3 → 只有 2 个 1
    assert.equal(store.leechIds().has(ok), false, '2/6 不算顽固（S 还有救的题不能误伤）')

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.7 判定：跳过(0) / 稍后(−1) 不算「不会」', () => {
    const { store, dir } = freshV5()
    const base = Date.now()
    const id = store.create({ content: '被跳过 4 次的题', answer: '', analysis: '' }, base)
    let now = base
    for (let i = 0; i < 4; i++) {
      now += 1000
      store.logSkip(id, now)
      now += 1000
      store.logSnooze(id, now)
    }
    assert.equal(store.leechIds().has(id), false, '跳过/稍后是时机信号，不是学习反馈')
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.7 重新学习：s/d 回初始、立刻可复习、判定清零，复习次数保留', () => {
    const { store, dir } = freshV5()
    const base = Date.now()
    const id = store.create({ content: '要重新学的题', answer: '', analysis: '' }, base)
    let now = failTimes(store, id, 4, base)
    assert.equal(store.leechIds().has(id), true)

    const before = store.getRow(id)
    assert.equal(before.n, 4)

    now += 1000
    store.resetLeech(id, now)
    const after = store.getRow(id)
    assert.equal(after.s, 1.0, '记忆强度回初始值')
    assert.equal(after.d, 5.0, '难度回初始值')
    assert.equal(after.next_due, now, '立刻可以复习')
    assert.equal(after.n, 4, '复习次数是历史统计，不清零')
    assert.equal(store.leechIds().has(id), false, '判定从此刻重新数')

    // 再来 3 次不会：仍然不够（重置之前的记录不计入）
    let t = now
    t = failTimes(store, id, 3, t)
    assert.equal(store.leechIds().has(id), false, '重置后要重新攒够 4 次')
    store.rate(id, 1, 0.85, t + 1000)
    assert.equal(store.leechIds().has(id), true)

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.7 调度：顽固题不进常规批次；全是顽固题时放宽，不允许假空窗', () => {
    const { store, dir } = freshV5()
    const now = Date.now()
    // 历史记录都放在 10 天前：否则会被「单题当日最多 2 次」挡掉，测的就不是顽固题了
    const base = now - 10 * DAY

    // A：顽固题（连续 4 次不会）
    const a = store.create({ content: '顽固 A', answer: '', analysis: '' }, base)
    failTimes(store, a, 4, base)
    // B：正常到期题
    const b = store.create({ content: '正常 B', answer: '', analysis: '' }, base)
    store.rate(b, 3, 0.85, base + 5000)

    // 两题都设成"现在到期"
    store.inner().prepare('UPDATE question SET next_due = ? WHERE id IN (?, ?)').run(now, a, b)

    const leech = store.leechIds()
    assert.equal(leech.has(a), true)
    const picked = pickCandidates(store.inner(), now, 5, leech)
    const ids = picked.items.map((x) => x.id)
    assert.deepEqual(ids, [b], '顽固题被排除，只留正常的 B')

    // 把 B 也变成顽固题 → 全是顽固题，必须放宽，否则弹窗会说"没有题目"
    failTimes(store, b, 4, base + 6000)
    store.inner().prepare('UPDATE question SET next_due = ? WHERE id = ?').run(now, b)
    const leech2 = store.leechIds()
    assert.equal(leech2.size, 2)
    const picked2 = pickCandidates(store.inner(), now, 5, leech2)
    assert.equal(picked2.items.length, 2, '全顽固时放宽，题还是要弹出来')

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // ===== v1.8：归档（v6 迁移）/ 按标签批量归档与删除 =====

  function freshV6() {
    const r = freshV5()
    r.store.migrateToV6()
    return r
  }

  test('v1.8 迁移：加 archived_at 列（默认 NULL），可重复调用，重开不回退', () => {
    const { store, dir } = fresh()
    const now = Date.now()
    store.create({ content: '归档迁移前的老题', answer: '', analysis: '' }, now)
    store.migrateToV2()
    store.migrateToV3()
    store.migrateToV4()
    store.migrateToV5()
    store.migrateToV6()
    assert.equal(store.getUserVersion(), 6)
    assert.equal(store.isV6Ready(), true)

    const row = store.inner().prepare('SELECT archived_at FROM question WHERE content = ?').get('归档迁移前的老题')
    assert.equal(row.archived_at, null, '老题默认未归档')

    store.migrateToV6() // 幂等
    assert.equal(store.getUserVersion(), 6)

    store.close()
    const reopened = new Store(join(dir, 't.db'))
    assert.equal(reopened.getUserVersion(), 6, '重新打开不回退')
    assert.equal(reopened.isV6Ready(), true)
    reopened.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.8 归档：不进正常题库、不进统计、不参与调度；可在归档列表查看并取消归档', () => {
    const { store, dir } = freshV6()
    const now = Date.now()
    const a = store.create({ content: '要归档的题', answer: '', analysis: '', tags: ['已考完'] }, now)
    const b = store.create({ content: '留下的题', answer: '', analysis: '' }, now)

    store.setArchived(a, true, now)
    assert.equal(store.getView(a, now).archived, true)
    assert.equal(store.getView(a, now).status, '已归档', '归档题状态单独显示')
    assert.deepEqual(store.list('all', '', now).map((v) => v.id), [b], '正常题库不再显示归档题')
    assert.deepEqual(store.list('all', '', now, null, true).map((v) => v.id), [a], '已归档列表能看到')
    assert.equal(store.totals(now).total, 1, '总题数只算未归档')
    assert.equal(store.totals(now).archived, 1)
    assert.deepEqual(store.getTags().map((t) => t.name), [], '正常标签列表不含归档题的标签')
    assert.deepEqual(store.getTags(true).map((t) => t.name), ['已考完'], '归档视图的标签统计单独算')

    // 调度：哪怕新题（n=0）也不能弹出来
    const picked = pickCandidates(store.inner(), now, 5)
    assert.deepEqual(picked.items.map((q) => q.id), [b], '归档题不参与复习调度')

    // 取消归档 → 回到正常题库，新题重新可复习
    store.setArchived(a, false, now + 1000)
    assert.equal(store.list('all', '', now + 1000).length, 2)
    assert.equal(store.totals(now + 1000).archived, 0)
    const picked2 = pickCandidates(store.inner(), now + 1000, 5)
    assert.equal(picked2.items.some((q) => q.id === a), true, '取消归档后恢复调度')

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.8 按标签批量归档 / 取消归档：只动未归档题，返回改动题数', () => {
    const { store, dir } = freshV6()
    const now = Date.now()
    const a = store.create({ content: '高数 A', answer: '', analysis: '', tags: ['高数'] }, now)
    const b = store.create({ content: '高数 B', answer: '', analysis: '', tags: ['高数', '重点'] }, now)
    const c = store.create({ content: '英语 C', answer: '', analysis: '', tags: ['英语'] }, now)

    const n = store.archiveByTag('高数', true, now)
    assert.equal(n, 2, '批量归档 2 道高数题')
    assert.deepEqual(store.list('all', '', now).map((v) => v.id), [c])
    assert.deepEqual(store.list('all', '', now, null, true).map((v) => v.id).sort(), [a, b].sort())
    assert.equal(store.archiveByTag('高数', true, now + 1), 0, '已归档的不会重复计')

    const back = store.archiveByTag('高数', false, now + 2)
    assert.equal(back, 2, '批量取消归档')
    assert.equal(store.list('all', '', now + 2).length, 3)

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.8 按标签批量删除：题、复习记录、标签关联一起删，其他题不受影响', () => {
    const { store, dir } = freshV6()
    const now = Date.now()
    const a = store.create({ content: '删 A', answer: '', analysis: '', tags: ['已考完'] }, now)
    const b = store.create({ content: '删 B', answer: '', analysis: '', tags: ['已考完'] }, now)
    const c = store.create({ content: '留 C', answer: '', analysis: '', tags: ['英语'] }, now)
    store.rate(a, 3, 0.85, now)
    store.rate(c, 3, 0.85, now)
    const logsBefore = store.inner().prepare('SELECT COUNT(*) c FROM review_log').get().c

    const n = store.removeByTag('已考完')
    assert.equal(n, 2)
    assert.equal(store.inner().prepare('SELECT COUNT(*) c FROM review_log').get().c, logsBefore - 1, '被删题的复习记录级联删除')
    assert.deepEqual(store.list('all', '', now).map((v) => v.id), [c], '没打这个标签的题保留')
    assert.equal(store.getView(a, now), null)
    assert.equal(store.getView(b, now), null)
    assert.equal(store.getTags().some((t) => t.name === '已考完'), false, '标签没有关联题后不再出现')
    assert.equal(store.removeByTag('不存在'), 0)

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // ===== v1.10：迁移 v7（short_answer 简答题标记）=====

  test('v1.10 迁移：加 short_answer 列（默认 0），可重复调用，重开不回退', () => {
    const { store, dir } = fresh()
    const now = Date.now()
    store.create({ content: 'v7 迁移前的老题', answer: '', analysis: '' }, now)
    store.migrateToV2()
    store.migrateToV3()
    store.migrateToV4()
    store.migrateToV5()
    store.migrateToV6()
    store.migrateToV7()
    assert.equal(store.getUserVersion(), 7)
    assert.equal(store.isV7Ready(), true)
    const row = store.inner().prepare('SELECT short_answer FROM question WHERE content = ?').get('v7 迁移前的老题')
    assert.equal(row.short_answer, 0, '老题默认不是简答题')

    store.migrateToV7() // 幂等
    assert.equal(store.getUserVersion(), 7)

    store.close()
    const reopened = new Store(join(dir, 't.db'))
    assert.equal(reopened.getUserVersion(), 7, '重新打开不回退')
    assert.equal(reopened.isV7Ready(), true)
    reopened.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('v1.10 简答题标记：新建/更新/视图/列表都保留 shortAnswer；缺省 false', () => {
    const { store, dir } = freshV6()
    store.migrateToV7()
    const now = Date.now()
    const a = store.create({ content: '简答题 A', answer: '标准答案', analysis: '', shortAnswer: true }, now)
    const b = store.create({ content: '普通题 B', answer: '', analysis: '' }, now)
    assert.equal(store.getRow(a).short_answer, 1)
    assert.equal(store.getRow(b).short_answer, 0)
    assert.equal(store.getView(a, now).shortAnswer, true)
    assert.equal(store.getView(b, now).shortAnswer, false)
    const listed = store.list('all', '', now)
    assert.equal(listed.find((v) => v.id === a).shortAnswer, true)
    assert.equal(listed.find((v) => v.id === b).shortAnswer, false)

    store.update(a, { content: '简答题 A', answer: '标准答案', analysis: '', shortAnswer: false }, now + 1)
    assert.equal(store.getRow(a).short_answer, 0, '可以取消简答标记')
    store.update(a, { content: '简答题 A', answer: '标准答案', analysis: '', shortAnswer: true }, now + 2)
    assert.equal(store.getRow(a).short_answer, 1, '可以重新勾选简答标记')

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  console.log(`\n全部 ${passed} 条核心断言通过`)
})()
