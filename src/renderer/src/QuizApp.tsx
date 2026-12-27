import { useEffect, useRef, useState } from 'react'
import type { GradeResult, QuizItem, Rating } from '../../shared/types'
import { MarkdownText } from './MarkdownText'

function dueText(it: QuizItem): string {
  if (it.isNew) return '新题'
  if (it.status === '已逾期') return `已逾期 ${Math.max(1, Math.floor(it.daysOverdue))} 天`
  if (it.status === '今日到期') return '今日到期'
  return ''
}

export default function QuizApp(): JSX.Element {
  const [items, setItems] = useState<QuizItem[] | null>(null)
  const [idx, setIdx] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const [canSnooze, setCanSnooze] = useState(true)
  // v1.6 答疑：单问单答，页面上把问过的累积成对话
  const [askReady, setAskReady] = useState(false)
  const [askOpen, setAskOpen] = useState(false)
  const [askInput, setAskInput] = useState('')
  const [asking, setAsking] = useState(false)
  const [qa, setQa] = useState<{ q: string; a: string; err?: string }[]>([])
  // v1.10 简答题：先写自己的答案 → AI 打分 → 按分数自动写入 1/2/3 自评
  const [draft, setDraft] = useState('')
  const [grading, setGrading] = useState(false)
  const [grade, setGrade] = useState<GradeResult | null>(null)
  const [gradeErr, setGradeErr] = useState<string | null>(null)
  const lock = useRef(false)
  const revealedRef = useRef(false)
  const idxRef = useRef(0)
  const itemsRef = useRef<QuizItem[] | null>(null)
  const canSnoozeRef = useRef(true)
  const gradeRef = useRef<GradeResult | null>(null)
  const draftRef = useRef('')

  revealedRef.current = revealed
  idxRef.current = idx
  itemsRef.current = items
  canSnoozeRef.current = canSnooze
  gradeRef.current = grade
  draftRef.current = draft

  useEffect(() => {
    void window.tixing.getBatch().then((r) => {
      if (r.ok) setItems(r.data)
    })
    void window.tixing.snoozeState().then((r) => {
      if (r.ok) setCanSnooze(r.data.allowed) // 当日第 4 次起置灰
    })
    // v1.6：没配接口地址或没 Key 时不显示答疑入口（否则点了才发现没配）
    void Promise.all([window.tixing.llmKeyState(), window.tixing.getSettings()]).then(([k, s]) => {
      const hasKey = k.ok && k.data.hasKey
      const hasBase = s.ok && String(s.data.llmBaseUrl ?? '').trim().length > 0
      setAskReady(hasKey && hasBase)
    })
  }, [])

  // 切题就清空答疑与本轮简答输入/评分（都不进库，只活在这一题的这一屏）
  useEffect(() => {
    setQa([])
    setAskOpen(false)
    setAskInput('')
    setDraft('')
    setGrade(null)
    setGradeErr(null)
    setGrading(false)
  }, [idx])


  useEffect(() => {
    window.focus()
  }, [idx])

  async function rate(rating: Rating): Promise<void> {
    const list = itemsRef.current
    const i = idxRef.current
    const cur = list?.[i]
    if (!cur || lock.current) return
    lock.current = true
    try {
      await window.tixing.rate(cur.id, rating)
      if (list && i + 1 < list.length) {
        setIdx(i + 1)
        setRevealed(false)
      } else {
        await window.tixing.done()
      }
    } finally {
      lock.current = false
    }
  }

  /** 切到下一题（AI 已自动自评后的「下一题」用；最后一题则关窗） */
  function advance(): void {
    const list = itemsRef.current
    const i = idxRef.current
    if (!list) return
    if (i + 1 < list.length) {
      setIdx(i + 1)
      setRevealed(false)
    } else {
      void window.tixing.done()
    }
  }

  /**
   * v1.10 简答题：把作答发给 AI 打分 → 按分数自动写入 1/2/3 自评（不打乱当前屏）。
   * 与手动作弊无关的硬规矩：失败不写任何库；成功后停在结果屏，让用户看得到分数/要点/标准答案，
   * 再按空格或点「下一题」继续。
   */
  async function gradeAndRate(): Promise<void> {
    const cur = itemsRef.current?.[idxRef.current]
    if (!cur || lock.current || grading) return
    const answer = draftRef.current.trim()
    if (!answer) {
      setGradeErr('先写下你的答案，再让 AI 打分')
      return
    }
    lock.current = true
    setGrading(true)
    setGradeErr(null)
    try {
      const g = await window.tixing.llmGrade(cur.id, answer)
      if (!g.ok) {
        setGradeErr(g.error)
        return
      }
      const rr = await window.tixing.rate(cur.id, g.data.rating)
      if (!rr.ok) {
        setGradeErr(rr.error)
        return
      }
      setGrade(g.data)
      setRevealed(true)
    } finally {
      lock.current = false
      setGrading(false)
    }
  }

  /** v1.1.1 稍后：关窗 + 10 分钟后重弹，写一条 rating = −1 的日志 */
  async function snooze(): Promise<void> {
    if (lock.current || !canSnoozeRef.current) return
    const cur = itemsRef.current?.[idxRef.current]
    if (!cur) return
    lock.current = true
    try {
      const r = await window.tixing.snooze(cur.id)
      if (!r.ok) setCanSnooze(false)
      // 成功时主进程会关掉本窗口
    } finally {
      lock.current = false
    }
  }

  /** v1.6 答疑：只把这一问发出去，历史只在本地累积显示，绝不回传给模型 */
  async function sendAsk(): Promise<void> {
    const q = askInput.trim()
    const cur = itemsRef.current?.[idxRef.current]
    if (!q || asking || !cur) return
    setAsking(true)
    setAskInput('')
    try {
      const r = await window.tixing.llmAsk(cur.id, q)
      setQa((prev) => [...prev, r.ok ? { q, a: r.data.answer } : { q, a: '', err: r.error }])
    } finally {
      setAsking(false)
    }
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      // 中文输入法激活时 keydown 会被 composition 吞掉/标记，必须跳过
      if (e.isComposing) return
      // v1.6：答疑框里只接 Esc（收起），其余键交给输入框。
      // 不加这段的话，在输入框里打「1」会被当成「不会」并直接跳题。
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
        if (e.code === 'Escape') {
          e.preventDefault()
          t.blur()
          setAskOpen(false)
        }
        return
      }
      const list = itemsRef.current
      const cur = list?.[idxRef.current]
      if (!cur) return

      if (e.code === 'Escape') {
        e.preventDefault()
        void window.tixing.skip(cur.id)
        return
      }
      if (e.code === 'KeyS') {
        if (canSnoozeRef.current) {
          e.preventDefault()
          void snooze()
        }
        return
      }
      if (!revealedRef.current) {
        if (e.code === 'Space' || e.code === 'Enter') {
          e.preventDefault()
          setRevealed(true)
        }
        return
      }
      // v1.10：AI 已按分数自动自评，结果屏只剩「下一题」一个动作
      if (gradeRef.current) {
        if (e.code === 'Space' || e.code === 'Enter') {
          e.preventDefault()
          advance()
        }
        return
      }
      if (e.code === 'Digit1' || e.code === 'Numpad1') {
        e.preventDefault()
        void rate(1)
      } else if (e.code === 'Digit2' || e.code === 'Numpad2') {
        e.preventDefault()
        void rate(2)
      } else if (e.code === 'Digit3' || e.code === 'Numpad3') {
        e.preventDefault()
        void rate(3)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!items) return <div className="quiz center muted">准备中…</div>
  if (items.length === 0) return <div className="quiz center muted">这一批没有题目</div>

  const it = items[idx]

  return (
    <div className="quiz">
      <div className="quiz-head">
        <span>
          题醒 · 本次 {idx + 1}/{items.length}
        </span>
        <div className="grow" />
        <span className="quiz-due">{dueText(it)}</span>
        <span
          className={'snooze-hint' + (canSnooze ? '' : ' off')}
          title={canSnooze ? '推迟 10 分钟后再弹' : '今日稍后次数已用完'}
          onClick={() => void snooze()}
        >
          稍后(S)
        </span>
        <span className="esc-hint">esc</span>
      </div>

      {!revealed ? (
        <div className="quiz-body">
          {it.overCap && (
            <div className="cap-note">今日已复习 2 次 · 建议上限已到，可以继续巩固</div>
          )}
          <div className="q-text">
            <MarkdownText text={it.content} />
          </div>
          {it.shortAnswer && (
            <div className="short-answer">
              <div className="label">你的答案</div>
              <textarea
                className="short-input"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="先写下你的答案，再让 AI 对照标准答案打分（Ctrl+Enter）"
                disabled={grading}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void gradeAndRate()
                  }
                }}
              />
              {gradeErr && <div className="grade-err">{gradeErr}</div>}
              <div className="short-actions">
                <button
                  className="primary"
                  onClick={() => void gradeAndRate()}
                  disabled={grading || !draft.trim() || !askReady}
                >
                  {grading ? 'AI 评分中…' : 'AI 打分'}
                </button>
                <span className="short-hint">
                  {askReady
                    ? 'Ctrl+Enter 打分 · 按分数自动自评 1/2/3，仍会显示标准答案与点评'
                    : '未配置 AI 接口/Key，暂时只能直接看答案（主窗口 → AI 设置）'}
                </span>
              </div>
            </div>
          )}
          <button className="reveal" onClick={() => setRevealed(true)}>
            显示答案 · 空格
          </button>
        </div>
      ) : (
        <div className="quiz-body">
          {it.overCap && (
            <div className="cap-note">今日已复习 2 次 · 建议上限已到，可以继续巩固</div>
          )}
          {grade && (
            <div className="grade-box">
              <div className="grade-head">
                <span className="grade-score">
                  {grade.score.toFixed(1).replace(/\.0$/, '')}
                  <small>/10</small>
                </span>
                <span className={'grade-verdict g' + grade.rating}>
                  {grade.rating === 3 ? '答对' : grade.rating === 2 ? '模糊' : '不会'} · 已按分数自动自评 {grade.rating}
                </span>
              </div>
              {grade.hits.length > 0 && (
                <div className="grade-line">
                  <span className="grade-k hit">命中</span>
                  <span>{grade.hits.join('；')}</span>
                </div>
              )}
              {grade.missing.length > 0 && (
                <div className="grade-line">
                  <span className="grade-k miss">遗漏</span>
                  <span>{grade.missing.join('；')}</span>
                </div>
              )}
              {grade.comment && <div className="grade-comment">{grade.comment}</div>}
            </div>
          )}
          <div className="q-text small">
            <MarkdownText text={it.content} />
          </div>
          <div className="answer-box">
            <div className="label">答案</div>
            <div className="a-text">
              <MarkdownText text={it.answer || '（无答案）'} />
            </div>
            {it.analysis && (
              <>
                <div className="label">解析</div>
                <div className="a-text">
                  <MarkdownText text={it.analysis} />
                </div>
              </>
            )}
          </div>
          {askReady && (
            <div className="ask">
              {!askOpen ? (
                <button className="ask-open" onClick={() => setAskOpen(true)}>
                  不懂，问一下
                </button>
              ) : (
                <div className="ask-panel">
                  <div className="ask-row">
                    <input
                      autoFocus
                      className="ask-input"
                      value={askInput}
                      placeholder="就这道题问一句，Enter 发送（Esc 收起）"
                      onChange={(e) => setAskInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          void sendAsk()
                        }
                      }}
                    />
                    <button
                      className="ask-send"
                      onClick={() => void sendAsk()}
                      disabled={asking || !askInput.trim()}
                    >
                      {asking ? '思考中…' : '问'}
                    </button>
                  </div>
                  {qa.length > 0 && (
                    <div className="ask-list">
                      {qa.map((item, i) => (
                        <div className="ask-item" key={i}>
                          <div className="ask-q">{item.q}</div>
                          {item.err ? (
                            <div className="ask-err">{item.err}</div>
                          ) : (
                            <div className="ask-a">
                              <MarkdownText text={item.a} />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="q-actions">
            {grade ? (
              <button className="next-btn" onClick={() => advance()}>
                {idx + 1 < items.length ? '下一题 · 空格' : '完成 · 空格'}
              </button>
            ) : (
              <>
                <button className="rate r1" onClick={() => void rate(1)}>
                  不会 1
                </button>
                <button className="rate r2" onClick={() => void rate(2)}>
                  模糊 2
                </button>
                <button className="rate r3" onClick={() => void rate(3)}>
                  答对 3
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
