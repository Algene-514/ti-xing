import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent as RClipboardEvent, DragEvent as RDragEvent } from 'react'
import { MarkdownText } from './MarkdownText'
import type {
  FilterKey,
  ImportPreview,
  LlmKeyState,
  QuestionInput,
  QuestionView,
  Settings,
  StatusSnapshot,
  TagInfo
} from '../../shared/types'
import { TAG_MAX_LEN } from '../../shared/types'
import { INTERVAL_MIN, INTERVAL_MAX } from '../../shared/settings'
import { fmtDueLabel } from '../../shared/derive'
import { masteryPercent } from '../../shared/srs'

type Mode = 'view' | 'edit' | 'new'

const EMPTY_FORM: QuestionInput = { content: '', answer: '', analysis: '', shortAnswer: false }

const FILTERS: { key: FilterKey; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'today', label: '今日' },
  { key: 'overdue', label: '已逾期' }
]

function msgOf(err: string): string {
  return err === 'DUPLICATE' ? '已有完全相同的题目' : err
}

/** v1.2 标签输入：中文/英文逗号分隔，trim 后去空 */
function parseTagText(text: string): string[] {
  return text
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 超过 TAG_MAX_LEN 个字符的标签截断（UI 层负责提示） */
function clipTag(tag: string): string {
  const chars = Array.from(tag)
  return chars.length > TAG_MAX_LEN ? chars.slice(0, TAG_MAX_LEN).join('') : tag
}

export default function MainApp(): JSX.Element {
  const [rows, setRows] = useState<QuestionView[]>([])
  /** 搜索框里的原始输入（未防抖） */
  const [queryInput, setQueryInput] = useState('')
  /** 防抖 200ms 后真正用于查询的串 */
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterKey>('all')
  /** v1.2 单选标签筛选；null = 不筛 */
  const [tagFilter, setTagFilter] = useState<string | null>(null)
  /** v1.8 是否正在看「已归档的题目」 */
  const [archivedView, setArchivedView] = useState(false)
  const [tags, setTags] = useState<TagInfo[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [mode, setMode] = useState<Mode>('view')
  const [form, setForm] = useState<QuestionInput>(EMPTY_FORM)
  /** 编辑表单里的标签文本（逗号分隔） */
  const [tagText, setTagText] = useState('')
  const [settings, setSettings] = useState<Settings | null>(null)
  const [snap, setSnap] = useState<StatusSnapshot | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  /** v1.9：每轮复习战报（独立于普通 toast，8 秒后自动消失） */
  const [roundSummary, setRoundSummary] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [dndOpen, setDndOpen] = useState(false)
  /** v1.2.1 自定义设置：输入草稿，失焦/回车才提交（避免输入中间态被当成非法值回退） */
  const [intervalDraft, setIntervalDraft] = useState('')
  const [retentionDraft, setRetentionDraft] = useState('')

  /** v1.3.0 导入预览（null = 未打开） */
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  /** 预览里勾中的下标；重复项不进集合 */
  const [picked, setPicked] = useState<Set<number>>(new Set())

  /** v1.4.0 AI 出题：配置弹窗（key 只进不出，界面永远拿不到明文） */
  const [llmOpen, setLlmOpen] = useState(false)
  const [llmBase, setLlmBase] = useState('')
  const [llmModel, setLlmModel] = useState('')
  const [llmCount, setLlmCount] = useState('5')
  const [llmKey, setLlmKey] = useState('')
  const [llmKeyInfo, setLlmKeyInfo] = useState<LlmKeyState | null>(null)

  const searchRef = useRef<HTMLInputElement>(null)

  const selected = useMemo(() => rows.find((r) => r.id === selectedId) ?? null, [rows, selectedId])

  // v1.2 §3.2：200ms 防抖，避免每次按键都查库
  useEffect(() => {
    const t = setTimeout(() => setQuery(queryInput.trim()), 200)
    return () => clearTimeout(t)
  }, [queryInput])

  const refresh = useCallback(async () => {
    const [listRes, statusRes, settingsRes, tagsRes] = await Promise.all([
      window.tixing.list(archivedView ? 'all' : filter, query, tagFilter, archivedView),
      window.tixing.status(),
      window.tixing.getSettings(),
      window.tixing.tags(archivedView)
    ])
    if (listRes.ok) setRows(listRes.data)
    if (statusRes.ok) setSnap(statusRes.data)
    if (settingsRes.ok) setSettings(settingsRes.data)
    if (tagsRes.ok) setTags(tagsRes.data)
  }, [filter, query, tagFilter, archivedView])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const t = setInterval(() => {
      void refresh()
    }, 15_000)
    return () => clearInterval(t)
  }, [refresh])

  // v1.9：复习弹窗关掉后，主窗口角落亮一行本轮战报；同时立刻刷新列表里的掌握度进度条
  useEffect(() => {
    const off = window.tixing.onRoundSummary((summary) => {
      setRoundSummary(summary.text)
      void refresh()
    })
    return off
  }, [refresh])

  useEffect(() => {
    if (!roundSummary) return
    const t = setTimeout(() => setRoundSummary(null), 8000)
    return () => clearTimeout(t)
  }, [roundSummary])

  // v1.2.1：设置值变化（加载完成 / 保存成功）后同步输入草稿
  useEffect(() => {
    if (!settings) return
    setIntervalDraft(String(settings.intervalMin))
    setRetentionDraft(String(Math.round(settings.retention * 100)))
  }, [settings?.intervalMin, settings?.retention])

  // 正在筛的标签被删光/全部归档（标签列表里不再有它）时自动退出筛选，否则会永远筛不到
  useEffect(() => {
    if (tagFilter && !tags.some((t) => t.name === tagFilter)) {
      setTagFilter(null)
    }
  }, [tagFilter, tags])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 4000)
    return () => clearTimeout(t)
  }, [toast])

  // v1.2 §3.3 快捷键：只在主窗口生效（复习弹窗是独立窗口，天然收不到），不注册全局快捷键
  useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      if (e.isComposing) return // 中文输入法组合中不处理
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.code === 'KeyF') {
        e.preventDefault()
        searchRef.current?.focus()
        return
      }
      if (mod && e.code === 'KeyN') {
        e.preventDefault()
        if (mode === 'view') startNew() // 编辑态不覆盖正在编辑的内容
        return
      }
      // Esc 只在焦点位于搜索框时清空搜索；在题目/答案/解析框内不响应
      if (e.code === 'Escape' && e.target === searchRef.current) {
        e.preventDefault()
        setQueryInput('')
        setQuery('')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode])

  async function patch(p: Partial<Settings>): Promise<void> {
    const r = await window.tixing.setSettings(p)
    if (r.ok) setSettings(r.data)
    else setToast(r.error)
  }

  // v1.2.1：间隔自定义（10–240 分钟整数），失焦或回车时提交
  async function commitInterval(): Promise<void> {
    const v = Number(intervalDraft.trim())
    if (!Number.isInteger(v) || v < INTERVAL_MIN || v > INTERVAL_MAX) {
      setIntervalDraft(String(settings?.intervalMin ?? 90))
      setToast(`间隔需在 ${INTERVAL_MIN}–${INTERVAL_MAX} 分钟之间（整数）`)
      return
    }
    await patch({ intervalMin: v })
  }

  // v1.2.1：保持率自定义（60–99%），失焦或回车时提交，存两位小数
  async function commitRetention(): Promise<void> {
    const v = Number(retentionDraft.trim())
    if (!Number.isFinite(v) || v < 60 || v > 99) {
      setRetentionDraft(String(Math.round((settings?.retention ?? 0.85) * 100)))
      setToast('保持率需在 60–99% 之间')
      return
    }
    await patch({ retention: Number((v / 100).toFixed(2)) })
  }

  function startNew(): void {
    if (archivedView) setArchivedView(false)
    setMode('new')
    setSelectedId(null)
    setForm(EMPTY_FORM)
    setTagText('')
  }

  function startEdit(): void {
    if (!selected) return
    setMode('edit')
    setForm({
      content: selected.content,
      answer: selected.answer,
      analysis: selected.analysis ?? '',
      shortAnswer: selected.shortAnswer === true
    })
    setTagText(selected.tags.join(', '))
  }

  function cancelForm(): void {
    setMode('view')
  }

  async function save(): Promise<void> {
    if (!form.content.trim()) {
      setToast('题目不能为空')
      return
    }
    const rawTags = parseTagText(tagText)
    const truncated = rawTags.some((t) => Array.from(t).length > TAG_MAX_LEN)
    const tagsToSave = rawTags.map(clipTag)
    const payload: QuestionInput = { ...form, tags: tagsToSave }

    if (mode === 'edit' && selectedId != null) {
      const r = await window.tixing.update(selectedId, payload)
      if (!r.ok) {
        setToast(msgOf(r.error))
        return
      }
      setMode('view')
      await refresh()
      setToast(truncated ? '已保存（超长标签名已截断为 12 字）' : '已保存')
      return
    }
    const r = await window.tixing.create(payload)
    if (!r.ok) {
      setToast(msgOf(r.error))
      return
    }
    setSelectedId(r.data)
    setMode('view')
    await refresh()
    setToast(truncated ? '已新建（超长标签名已截断为 12 字）' : '已新建')
  }

  async function removeSelected(): Promise<void> {
    if (!selected) return
    const ok = window.confirm(`删除「${selected.content.slice(0, 20)}」？\n该题的所有复习记录会一并删除。`)
    if (!ok) return
    const r = await window.tixing.remove(selected.id)
    if (!r.ok) {
      setToast(r.error)
      return
    }
    setSelectedId(null)
    setMode('view')
    await refresh()
    setToast('已删除')
  }

  /** v1.8：单题归档 / 取消归档 */
  async function setSelectedArchived(archived: boolean): Promise<void> {
    if (!selected) return
    const r = await window.tixing.archive(selected.id, archived)
    if (!r.ok) {
      setToast(r.error)
      return
    }
    setSelectedId(null)
    setMode('view')
    await refresh()
    setToast(archived ? '已归档，可在「已归档」里查看或取消归档' : '已取消归档，题目回到正常题库')
  }

  /** v1.8：按标签批量归档（当前标签） */
  async function archiveByTag(): Promise<void> {
    if (!tagFilter) return
    const count = tags.find((t) => t.name === tagFilter)?.count ?? 0
    if (count === 0) {
      setToast('这个标签下没有题目')
      return
    }
    const ok = window.confirm(
      `归档标签「${tagFilter}」下的全部 ${count} 道题？\n\n归档后不再显示在正常题库，也不会再弹窗复习；可在「已归档」里随时查看和取消归档。`
    )
    if (!ok) return
    const r = await window.tixing.archiveByTag(tagFilter)
    if (!r.ok) {
      setToast(r.error)
      return
    }
    setSelectedId(null)
    setMode('view')
    await refresh()
    setToast(`已归档 ${r.data} 道题`)
  }

  /** v1.8：按标签批量取消归档（当前标签，归档视图用） */
  async function unarchiveByTag(): Promise<void> {
    if (!tagFilter) return
    const count = tags.find((t) => t.name === tagFilter)?.count ?? 0
    if (count === 0) {
      setToast('这个标签下没有题目')
      return
    }
    const ok = window.confirm(`取消归档标签「${tagFilter}」下的全部 ${count} 道题？\n\n它们会回到正常题库并恢复复习安排。`)
    if (!ok) return
    const r = await window.tixing.archiveByTag(tagFilter, false)
    if (!r.ok) {
      setToast(r.error)
      return
    }
    setSelectedId(null)
    setMode('view')
    await refresh()
    setToast(`已取消归档 ${r.data} 道题`)
  }

  /** v1.8：按标签批量删除（当前标签） */
  async function removeByTag(): Promise<void> {
    if (!tagFilter) return
    const count = tags.find((t) => t.name === tagFilter)?.count ?? 0
    if (count === 0) {
      setToast('这个标签下没有题目')
      return
    }
    const ok = window.confirm(
      `删除标签「${tagFilter}」下的全部 ${count} 道题？\n\n该题的所有复习记录会一并删除，且不能恢复。`
    )
    if (!ok) return
    const r = await window.tixing.removeByTag(tagFilter)
    if (!r.ok) {
      setToast(r.error)
      return
    }
    setSelectedId(null)
    setMode('view')
    setTagFilter(null)
    await refresh()
    setToast(`已删除 ${r.data} 道题`)
  }

  /** v1.7 顽固题：当成新题重来（s/d 回初始值，判定从此刻重新数） */
  async function relearn(): Promise<void> {
    if (!selected) return
    const ok = window.confirm(
      `把「${selected.content.slice(0, 20)}」当作新题重新学？\n\n这会把它的记忆强度和难度重置为初始值，之前的「不会」不再计入顽固判定。复习记录保留。`
    )
    if (!ok) return
    const r = await window.tixing.resetLeech(selected.id)
    if (!r.ok) {
      setToast(r.error)
      return
    }
    await refresh()
    setToast('已重新开始学习这道题')
  }

  async function startNow(): Promise<void> {
    const r = await window.tixing.startQuizNow()
    if (!r.ok) {
      setToast('操作失败')
      return
    }
    if (!r.data.ok) {
      setToast(r.data.reason === 'capped' ? '今日已达上限，明日继续' : '暂无到期题目')
      return
    }
    setToast(
      r.data.remind === 'daily-cap'
        ? `今日已到建议上限（每题 2 次），可继续复习（${r.data.count} 题）`
        : `弹窗已打开（${r.data.count} 题）`
    )
  }

  /**
   * v1.3.0 导入第一步：选文件/文件夹 → 主进程解析 + 判重 → 打开预览。
   * 默认全勾，重复项灰显且不进勾选集合。
   */
  async function openPreview(kind: 'files' | 'dir'): Promise<void> {
    setBusy(true)
    try {
      const r = await window.tixing.importPreview(kind)
      if (!r.ok) {
        setToast(`导入失败：${msgOf(r.error)}`)
        return
      }
      if (!r.data) return // 用户取消
      const p = r.data
      if (p.items.length === 0) {
        setToast(p.failedFiles > 0 ? `没有解析出题目（${p.failedFiles} 个文件读取失败或为空）` : '没有解析出题目')
        return
      }
      setPreview(p)
      setPicked(new Set(p.items.filter((i) => !i.duplicate).map((i) => i.index)))
    } catch (e) {
      setToast(`导入失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  function togglePick(index: number): void {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  /** v1.3.0 导入第二步：按勾选的下标提交（题干全文留在主进程） */
  async function commitPreview(): Promise<void> {
    if (!preview || picked.size === 0) return
    setBusy(true)
    try {
      const r = await window.tixing.importCommit(preview.id, Array.from(picked))
      if (!r.ok) {
        setToast(`导入失败：${msgOf(r.error)}`)
        return
      }
      const { inserted, skipped, imagesSkipped } = r.data
      const parts = [`已导入 ${inserted} 道`]
      if (skipped > 0) parts.push(`跳过重复 ${skipped} 道`)
      if (imagesSkipped > 0) parts.push(`${imagesSkipped} 张图跳过（超 10MB 或找不到）`)
      setToast(parts.join(' · '))
      setPreview(null)
      setPicked(new Set())
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  // ---------- v1.4.0 AI 出题 ----------

  async function openLlmSettings(): Promise<void> {
    const st = await window.tixing.llmKeyState()
    if (st.ok) setLlmKeyInfo(st.data)
    setLlmBase(settings?.llmBaseUrl ?? '')
    setLlmModel(settings?.llmModel ?? '')
    setLlmCount(String(settings?.llmCount ?? 5))
    setLlmKey('')
    setLlmOpen(true)
  }

  async function clearLlmKey(): Promise<void> {
    const r = await window.tixing.llmSetKey('')
    if (r.ok) {
      setLlmKeyInfo(r.data)
      setToast('已清除 API Key')
    } else {
      setToast(r.error)
    }
  }

  async function saveLlmSettings(): Promise<void> {
    const n = Number(llmCount)
    if (!Number.isInteger(n) || n < 1 || n > 10) {
      setToast('每次题数需在 1–10 之间')
      return
    }
    setBusy(true)
    try {
      const r = await window.tixing.setSettings({ llmBaseUrl: llmBase, llmModel, llmCount: n })
      if (!r.ok) {
        setToast(`保存失败：${r.error}`)
        return
      }
      setSettings(r.data)
      if (llmKey.trim()) {
        const k = await window.tixing.llmSetKey(llmKey)
        if (!k.ok) {
          setToast(`保存 Key 失败：${k.error}`)
          return
        }
        setLlmKeyInfo(k.data)
        setLlmKey('')
      }
      setToast('AI 出题设置已保存')
      setLlmOpen(false)
    } finally {
      setBusy(false)
    }
  }

  /** 选一篇笔记 → 模型出题 → 复用导入预览勾选（草稿，不自动入库） */
  async function runAiGenerate(): Promise<void> {
    if (!settings?.llmBaseUrl) {
      setToast('还没有配置接口地址与 Key')
      await openLlmSettings()
      return
    }
    setBusy(true)
    setToast('正在生成题目，可能需要 30–60 秒…')
    try {
      const r = await window.tixing.llmGenerate()
      if (!r.ok) {
        setToast(`AI 出题失败：${r.error}`)
        return
      }
      if (!r.data) return // 用户取消选文件
      const p = r.data
      if (p.items.length === 0) {
        setToast('模型没有产出可用的题目，可以再试一次')
        return
      }
      setPreview(p)
      setPicked(new Set(p.items.filter((i) => !i.duplicate).map((i) => i.index)))
    } finally {
      setBusy(false)
    }
  }

  // ---------- v1.5.0 图片：粘贴 / 拖放 → 落盘 → 光标处插入引用 ----------

  /** 图片落进 userData/assets，然后在光标处插 `![](asset://xxx.png)`（只认图片，普通文字粘贴不拦） */
  async function insertImageFile(
    file: File,
    field: 'content' | 'answer' | 'analysis',
    el: HTMLTextAreaElement
  ): Promise<void> {
    const MAX = 10 * 1024 * 1024
    if (file.size > MAX) {
      setToast(`图片超过 10MB（${(file.size / 1024 / 1024).toFixed(1)}MB），没有插入`)
      return
    }
    const ext = (file.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg')
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await file.arrayBuffer())
    } catch {
      setToast('读不了这张图片')
      return
    }
    const r = await window.tixing.assetSave(bytes, ext)
    if (!r.ok) {
      setToast(`插图失败：${r.error}`)
      return
    }
    const md = `![](${r.data.url})`
    const start = el.selectionStart ?? form[field].length
    const end = el.selectionEnd ?? start
    const next = form[field].slice(0, start) + md + form[field].slice(end)
    setForm((f) => ({ ...f, [field]: next }))
    requestAnimationFrame(() => {
      el.focus()
      el.selectionStart = el.selectionEnd = start + md.length
    })
  }

  /** 三个编辑框共用：粘贴剪贴板里的图 / 拖入图片文件 */
  function imageHandlers(field: 'content' | 'answer' | 'analysis') {
    return {
      onPaste: (e: RClipboardEvent<HTMLTextAreaElement>) => {
        const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'))
        if (!file) return
        e.preventDefault()
        void insertImageFile(file, field, e.currentTarget)
      },
      onDragOver: (e: RDragEvent<HTMLTextAreaElement>) => {
        if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault()
      },
      onDrop: (e: RDragEvent<HTMLTextAreaElement>) => {
        const file = Array.from(e.dataTransfer?.files ?? []).find((f) => f.type.startsWith('image/'))
        if (!file) return
        e.preventDefault()
        void insertImageFile(file, field, e.currentTarget)
      }
    }
  }

  const emptyHint = archivedView
    ? query
      ? '没有匹配的已归档题目'
      : '还没有已归档的题目'
    : snap?.total === 0
      ? '题库还是空的，点「+ 新建题目」录一道'
      : query
        ? '没有匹配的题目'
        : '这个筛选下没有题目'
  const tagCount = tagFilter ? (tags.find((t) => t.name === tagFilter)?.count ?? 0) : 0

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">题醒</div>

        <label className="ctl">
          <input
            type="checkbox"
            checked={settings?.enabled ?? true}
            onChange={(e) => void patch({ enabled: e.target.checked })}
          />
          锁屏复习
        </label>

        <label className="ctl" title={`自定义间隔，${INTERVAL_MIN}–${INTERVAL_MAX} 分钟`}>
          间隔
          <input
            type="number"
            className="num-input"
            min={INTERVAL_MIN}
            max={INTERVAL_MAX}
            step={1}
            value={intervalDraft}
            onChange={(e) => setIntervalDraft(e.target.value)}
            onBlur={() => void commitInterval()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
          分钟
        </label>

        <label className="ctl">
          每次
          <select
            value={String(settings?.batchSize ?? 5)}
            onChange={(e) => void patch({ batchSize: Number(e.target.value) })}
          >
            <option value="3">3</option>
            <option value="5">5</option>
            <option value="10">10</option>
          </select>
          题
        </label>

        <label className="ctl" title="自定义保持率（60–99%）；仅对之后的复习生效，不回溯重算已排好的到期日">
          保持率
          <input
            type="number"
            className="num-input"
            min={60}
            max={99}
            step={0.1}
            value={retentionDraft}
            onChange={(e) => setRetentionDraft(e.target.value)}
            onBlur={() => void commitRetention()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
          %
        </label>

        <div className="grow" />

        <div className="dnd-wrap">
          <button
            className={'ghost dnd-btn' + (settings?.dndEnabled ? ' on' : '')}
            title="免打扰时段"
            onClick={() => setDndOpen((v) => !v)}
          >
            ⏰
          </button>
          {dndOpen && settings && (
            <div className="dnd-pop">
              <label className="dnd-row">
                <input
                  type="checkbox"
                  checked={settings.dndEnabled}
                  onChange={(e) => void patch({ dndEnabled: e.target.checked })}
                />
                免打扰时段
              </label>
              <div className="dnd-times">
                <input
                  type="time"
                  value={settings.dndStart}
                  disabled={!settings.dndEnabled}
                  onChange={(e) => void patch({ dndStart: e.target.value })}
                />
                <span>–</span>
                <input
                  type="time"
                  value={settings.dndEnd}
                  disabled={!settings.dndEnabled}
                  onChange={(e) => void patch({ dndEnd: e.target.value })}
                />
              </div>
              <div className="dnd-hint">区间内不自动弹窗；手动「立即复习」不受影响</div>
            </div>
          )}
        </div>

        <div className="stat">
          {snap
            ? snap.dnd
              ? `免打扰中 · ${snap.dndResumeText} 恢复 · 待复习 ${snap.pending}`
              : `下次弹窗 ${snap.nextFireInMin} 分 · 待复习 ${snap.pending}`
            : ''}
        </div>
        <button className="primary" onClick={() => void startNow()}>
          立即复习
        </button>
      </header>

      <div className="layout">
        <aside className="list-pane">
          <input
            ref={searchRef}
            className="search"
            placeholder="搜索题目 / 答案 / 解析 / 标签"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
          />
          <div className="chips">
            {archivedView ? (
              <span className="archived-title">已归档的题目</span>
            ) : (
              FILTERS.map((f) => (
                <button
                  key={f.key}
                  className={'chip' + (filter === f.key ? ' active' : '')}
                  onClick={() => setFilter(f.key)}
                >
                  {f.label}
                </button>
              ))
            )}
            <div className="grow" />
            <button
              className={'chip archive-toggle' + (archivedView ? ' active' : '')}
              onClick={() => {
                setArchivedView((v) => !v)
                setSelectedId(null)
                setMode('view')
                setFilter('all')
                setTagFilter(null)
              }}
              title="已归档的题目不显示在正常题库、也不会弹窗复习"
            >
              {archivedView ? '返回题库' : `已归档${snap ? ` ${snap.archived}` : ''}`}
            </button>
          </div>

          {tags.length > 0 && (
            <select
              className="tag-filter"
              value={tagFilter ?? ''}
              onChange={(e) => setTagFilter(e.target.value || null)}
              title={archivedView ? '按标签筛选已归档题目' : '按标签筛选（单选）'}
            >
              <option value="">全部标签</option>
              {tags.map((t) => (
                <option key={t.id} value={t.name}>
                  {t.name}（{t.count}）
                </option>
              ))}
            </select>
          )}

          {tagFilter && (
            <div className="tag-bulk">
              <span className="tag-bulk-label">
                「{tagFilter}」{tagCount} 道
              </span>
              {archivedView ? (
                <button className="ghost" onClick={() => void unarchiveByTag()}>
                  批量取消归档
                </button>
              ) : (
                <>
                  <button className="ghost" onClick={() => void archiveByTag()}>
                    归档此标签
                  </button>
                  <button className="ghost danger" onClick={() => void removeByTag()}>
                    删除此标签
                  </button>
                </>
              )}
            </div>
          )}

          <div className="rows">
            {rows.length === 0 && <div className="empty small-pad">{emptyHint}</div>}
            {rows.map((r) => (
              <button
                key={r.id}
                className={'row' + (r.id === selectedId ? ' active' : '')}
                onClick={() => {
                  setSelectedId(r.id)
                  setMode('view')
                }}
              >
                <div className="row-main">
                  <span className={'due ' + dueClass(r)}>{fmtDueLabel(r)}</span>
                  {r.leech && (
                    <span className="badge leech" title="连续多次「不会」，已移出常规复习批次">
                      顽固
                    </span>
                  )}
                  <span className="row-title">{r.content.slice(0, 30)}</span>
                </div>
                <div className="row-sub">
                  复习 {r.n} 次
                  {r.r != null && ` · S=${r.s.toFixed(1)} 天 · R=${r.r.toFixed(2)}`}
                </div>
                <div className="row-mastery">
                  <MasteryBar n={r.n} s={r.s} />
                  <span className="mastery-pct">掌握 {masteryPercent(r.n, r.s)}%</span>
                </div>
                {r.tags.length > 0 && (
                  <div className="row-tags">
                    {r.tags.slice(0, 3).map((t) => (
                      <span key={t} className="tag">
                        {t}
                      </span>
                    ))}
                    {r.tags.length > 3 && <span className="tag tag-more">+{r.tags.length - 3}</span>}
                  </div>
                )}
              </button>
            ))}
          </div>

          {!archivedView && (
            <div className="list-actions">
              <button
                className="ghost"
                onClick={startNew}
                disabled={mode !== 'view' || busy}
                title={mode !== 'view' ? '先保存或取消当前编辑' : '新建题目（Ctrl+N）'}
              >
                + 新建
              </button>
              <button className="ghost" onClick={() => void openPreview('files')} disabled={busy}>
                导入 .md 文件
              </button>
              <button className="ghost" onClick={() => void openPreview('dir')} disabled={busy}>
                导入文件夹
              </button>
              <button
                className="ghost"
                onClick={() => void runAiGenerate()}
                disabled={busy}
                title="用 AI 从一篇笔记生成题目草稿（勾选后才入库）"
              >
                AI 出题…
              </button>
              <button className="ghost" onClick={() => void openLlmSettings()} disabled={busy} title="配置接口地址与 API Key">
                AI 设置
              </button>
            </div>
          )}
        </aside>

        <section className="detail">
          {mode === 'view' && selected && (
            <>
              <div className="detail-head">
                <span className={'due ' + dueClass(selected)}>{fmtDueLabel(selected)}</span>
                {selected.leech && (
                  <span className="badge leech" title="连续多次「不会」，已移出常规复习批次">
                    顽固
                  </span>
                )}
                {selected.shortAnswer && (
                  <span className="badge short" title="复习时先写作答，再由 AI 打分并自动自评">
                    简答
                  </span>
                )}
                <div className="grow" />
                {selected.archived ? (
                  <button
                    className="ghost"
                    onClick={() => void setSelectedArchived(false)}
                    title="取消归档，题目回到正常题库并恢复复习安排"
                  >
                    取消归档
                  </button>
                ) : (
                  <>
                    {selected.leech && (
                      <button className="ghost" onClick={() => void relearn()} title="当作新题重来，判定立刻清零">
                        重新学习
                      </button>
                    )}
                    <button
                      className="ghost"
                      onClick={() => void setSelectedArchived(true)}
                      title="归档后不再显示在正常题库，也不会再弹出复习"
                    >
                      归档
                    </button>
                  </>
                )}
                <button className="ghost" onClick={startEdit}>
                  编辑
                </button>
                <button className="ghost danger" onClick={() => void removeSelected()}>
                  删除
                </button>
              </div>
              {selected.archived && (
                <div className="archived-note">
                  这道题已归档：不会出现在正常题库，也不会再弹窗复习。复习惯性和记录都保留着，
                  点「取消归档」随时可以回到题库。
                </div>
              )}
              {selected.leech && !selected.archived && (
                <div className="leech-note">
                  这道题最近连续几次都被评为「不会」。它暂时不进常规复习，直到你点「重新学习」——
                  不是放弃它，是别让它挤掉其它该复习的题。
                </div>
              )}
              <div className="mastery-card">
                <div className="mastery-card-head">
                  <span>掌握度</span>
                  <b>{masteryPercent(selected.n, selected.s)}%</b>
                </div>
                <MasteryBar n={selected.n} s={selected.s} big />
                <div className="mastery-hint">
                  {selected.n === 0
                    ? '新题还没开始，答一次后进度条就会涨'
                    : `由记忆强度 S = ${selected.s.toFixed(1)} 天估算；每次答对都会让它往前挪`}
                </div>
              </div>
              <h3>题目</h3>
              <div className="block">
                <MarkdownText text={selected.content} />
              </div>
              <h3>答案</h3>
              <div className="block">
                <MarkdownText text={selected.answer || '（空）'} />
              </div>
              <h3>解析</h3>
              <div className="block">
                <MarkdownText text={selected.analysis || '（无）'} />
              </div>
              {selected.tags.length > 0 && (
                <>
                  <h3>标签</h3>
                  <div className="row-tags">
                    {selected.tags.map((t) => (
                      <span key={t} className="tag">
                        {t}
                      </span>
                    ))}
                  </div>
                </>
              )}
            </>
          )}

          {mode === 'view' && !selected && (
            <div className="empty">
              {archivedView ? (
                <>
                  选中左侧已归档题目查看，或
                  <button className="primary" onClick={() => setArchivedView(false)}>
                    返回题库
                  </button>
                </>
              ) : (
                <>
                  {snap?.total ? '选中左侧题目查看，或' : '题库还是空的，'}
                  <button className="primary" onClick={startNew}>
                    + 新建题目
                  </button>
                </>
              )}
            </div>
          )}

          {(mode === 'edit' || mode === 'new') && (
            <form
              className="form"
              onSubmit={(e) => {
                e.preventDefault()
                void save()
              }}
            >
              <h3>题目</h3>
              <textarea
                autoFocus
                value={form.content}
                onChange={(e) => setForm({ ...form, content: e.target.value })}
                placeholder="题干，支持多行；可粘贴或拖入图片"
                {...imageHandlers('content')}
              />
              <h3>答案</h3>
              <textarea
                value={form.answer}
                onChange={(e) => setForm({ ...form, answer: e.target.value })}
                placeholder="可为空；可粘贴或拖入图片"
                {...imageHandlers('answer')}
              />
              <h3>解析</h3>
              <textarea
                value={form.analysis}
                onChange={(e) => setForm({ ...form, analysis: e.target.value })}
                placeholder="可为空；可粘贴或拖入图片"
                {...imageHandlers('analysis')}
              />
              <h3>题型</h3>
              <label className="form-check">
                <input
                  type="checkbox"
                  checked={form.shortAnswer === true}
                  onChange={(e) => setForm({ ...form, shortAnswer: e.target.checked })}
                />
                <span>
                  简答题（复习时先输入答案，可用 AI 打分并自动自评 1/2/3）
                </span>
              </label>
              <h3>标签</h3>
              <input
                className="tag-input"
                value={tagText}
                onChange={(e) => setTagText(e.target.value)}
                placeholder="逗号分隔，如：高数, 极限（每个不超过 12 字）"
              />
              <div className="actions">
                <button className="primary" type="submit">
                  保存
                </button>
                <button className="ghost" type="button" onClick={cancelForm}>
                  取消
                </button>
              </div>
            </form>
          )}
        </section>
      </div>

      <footer className="statusbar">
        <span>题库 {snap?.total ?? 0} 题</span>
        <span>待复习 {snap?.pending ?? 0} 题</span>
        <div className="grow" />
        <span>{snap?.dnd ? `免打扰中 · ${snap.dndResumeText} 恢复` : settings?.enabled ? '' : '定时弹窗已暂停'}</span>
      </footer>

      {preview && (
        <div className="modal-mask" onClick={() => setPreview(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>导入预览</h3>
            <p className="modal-stat">
              解析 {preview.files} 个文件 · {preview.items.length} 道题
              {preview.items.some((i) => i.duplicate) &&
                ` · 重复 ${preview.items.filter((i) => i.duplicate).length} 道（灰显不可勾）`}
              {preview.failedFiles > 0 && ` · ${preview.failedFiles} 个文件无题目或读取失败`}
            </p>
            {preview.notice && <p className="modal-stat">{preview.notice}</p>}
            <div className="modal-list">
              {preview.items.map((it) => (
                <label key={it.index} className={'prev-row' + (it.duplicate ? ' dup' : '')} title={it.source}>
                  <input
                    type="checkbox"
                    disabled={it.duplicate}
                    checked={picked.has(it.index)}
                    onChange={() => togglePick(it.index)}
                  />
                  <span className="prev-title">{it.title || '（无标题）'}</span>
                  {it.tags.map((t) => (
                    <span key={t} className="tag">
                      {t}
                    </span>
                  ))}
                  <div className="grow" />
                  <span className="prev-meta">D={it.difficulty}</span>
                  {it.images > 0 && <span className="prev-meta">🖼{it.images}</span>}
                  {it.duplicate && <span className="prev-dup">重复</span>}
                </label>
              ))}
            </div>
            <div className="actions">
              <button className="primary" disabled={busy || picked.size === 0} onClick={() => void commitPreview()}>
                导入 {picked.size} 道
              </button>
              <button className="ghost" onClick={() => setPreview(null)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {llmOpen && (
        <div className="modal-mask" onClick={() => setLlmOpen(false)}>
          <div className="modal llm-modal" onClick={(e) => e.stopPropagation()}>
            <h3>AI 出题设置</h3>
            <p className="modal-stat">
              接口需兼容 OpenAI（`POST /chat/completions`）。本地 Ollama 可填 `http://127.0.0.1:11434/v1`，全程离线。
            </p>
            <label className="llm-row">
              <span>接口地址</span>
              <input value={llmBase} onChange={(e) => setLlmBase(e.target.value)} placeholder="https://api.deepseek.com/v1" />
            </label>
            <label className="llm-row">
              <span>模型</span>
              <input value={llmModel} onChange={(e) => setLlmModel(e.target.value)} placeholder="deepseek-chat" />
            </label>
            <label className="llm-row">
              <span>每次题数</span>
              <input
                type="number"
                min={1}
                max={10}
                value={llmCount}
                onChange={(e) => setLlmCount(e.target.value)}
                className="num"
              />
            </label>
            <label className="llm-row">
              <span>API Key</span>
              <input
                type="password"
                value={llmKey}
                onChange={(e) => setLlmKey(e.target.value)}
                placeholder={llmKeyInfo?.hasKey ? `已保存 ${llmKeyInfo.hint}（留空不修改）` : 'sk-...'}
              />
            </label>
            {llmKeyInfo && !llmKeyInfo.encryptAvailable && (
              <p className="modal-stat warn">系统加密不可用，无法保存 Key（不做明文降级）。</p>
            )}
            <div className="actions">
              <button className="primary" disabled={busy} onClick={() => void saveLlmSettings()}>
                保存
              </button>
              {llmKeyInfo?.hasKey && (
                <button className="ghost danger" disabled={busy} onClick={() => void clearLlmKey()}>
                  清除 Key
                </button>
              )}
              <button className="ghost" onClick={() => setLlmOpen(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {roundSummary && <div className="round-summary">{roundSummary}</div>}
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}

/** v1.9：掌握度进度条（0–100%，对数刻度，由 shared/srs.ts 的 masteryPercent 算） */
function MasteryBar({ n, s, big = false }: { n: number; s: number; big?: boolean }): JSX.Element {
  const pct = masteryPercent(n, s)
  return (
    <span
      className={'mastery-bar' + (big ? ' big' : '')}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      title={`掌握度 ${pct}%（由记忆强度 S 估算）`}
    >
      <i style={{ width: `${pct}%` }} />
    </span>
  )
}

function dueClass(v: QuestionView): string {
  if (v.status === '已逾期') return 'c-bad'
  if (v.status === '今日到期') return 'c-warn'
  if (v.status === '新题') return 'c-new'
  return 'c-muted'
}
