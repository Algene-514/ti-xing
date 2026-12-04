// v1.4.0 AI 出题：模型输出不可信，必须按顺序洗成入库结构。
// 本文件是纯函数（无网络、无 fs、无 electron），便于单测 —— 模型的"野"全在这里被收住。

import type { LlmQuestion } from './types'

/** 喂给模型的正文上限（超出只取前 N 字，草案 §3.1） */
export const LLM_BODY_LIMIT = 8000

/** 每次题数范围（草案 §4） */
export const LLM_COUNT_MIN = 1
export const LLM_COUNT_MAX = 10
export const LLM_COUNT_DEFAULT = 5

/** 写死，不进设置（草案 §8 未决事项） */
export const LLM_TEMPERATURE = 0.4
export const LLM_TIMEOUT_MS = 60_000

export const DEFAULT_LLM_BASE_URL = 'https://api.deepseek.com/v1'
export const DEFAULT_LLM_MODEL = 'deepseek-chat'

/** 笔记过长时截断（题干回答要靠正文，太长的笔记反而稀释信号） */
export function truncateNote(body: string, limit = LLM_BODY_LIMIT): { body: string; truncated: boolean } {
  const text = body.replace(/\r\n?/g, '\n').trim()
  if (text.length <= limit) return { body: text, truncated: false }
  return { body: text.slice(0, limit), truncated: true }
}

/**
 * Prompt 模板（草案 §5.2）。
 * 三条硬要求都是为了"题目自包含" —— 模型最容易犯的错是出"上文提到的那段话说明什么"。
 */
export function buildPrompt(fileName: string, body: string, count: number): string {
  const n = Math.min(LLM_COUNT_MAX, Math.max(LLM_COUNT_MIN, Math.round(count) || LLM_COUNT_DEFAULT))
  return [
    `你是间隔重复题库的出题人。下面是用户的一篇笔记。请据此出 ${n} 道题。`,
    '',
    '硬性要求：',
    '1. 每道题必须自包含：不读原文也能判断答得对不对。',
    '   禁止出现"上文""这篇文章""作者提到""该定义"等指代。',
    '2. 考理解与关键结论，不要考排版、页码、举例里的无关细节。',
    '3. answer 必须准确且简短（1–3 句）；analysis 说明为什么（没有就留空字符串）。',
    '4. 题目之间不要重复同一个考点。',
    '5. 只输出 JSON，不要任何解释文字，格式严格为：',
    '{"questions":[{"content":"题干","answer":"答案","analysis":"解析"}]}',
    '',
    `笔记标题：${fileName}`,
    '笔记正文：',
    body
  ].join('\n')
}

/**
 * 从模型回复里挖出 JSON：剥代码围栏 → 取第一个 { 到最后一个 } → parse。
 * 模型很喜欢前后加"好的，以下是题目："这种寒暄。
 */
export function extractJson(reply: string): unknown {
  let text = String(reply ?? '').trim()
  // ```json ... ``` / ``` ... ```
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) text = fence[1].trim()

  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('模型返回的内容里没有 JSON')
  const slice = text.slice(start, end + 1)
  try {
    return JSON.parse(slice)
  } catch {
    throw new Error('模型返回的不是合法 JSON')
  }
}

/**
 * 清洗成可信的题目数组：丢空题、补空字段、截断超量。
 * 全部无效 → 抛错（调用方据此提示"再试一次"，绝不入预览）。
 */
export function normalizeQuestions(raw: unknown, max: number): LlmQuestion[] {
  const list = (raw as { questions?: unknown })?.questions
  if (!Array.isArray(list)) throw new Error('模型返回的 JSON 里没有 questions 数组')

  const out: LlmQuestion[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const q = item as Record<string, unknown>
    const content = typeof q.content === 'string' ? q.content.trim() : ''
    if (!content) continue
    out.push({
      content,
      answer: typeof q.answer === 'string' ? q.answer.trim() : '',
      analysis: typeof q.analysis === 'string' ? q.analysis.trim() : ''
    })
  }
  if (out.length === 0) throw new Error('模型没有产出有效题目')
  return out.slice(0, Math.max(1, Math.min(LLM_COUNT_MAX, Math.round(max) || LLM_COUNT_DEFAULT)))
}

/** HTTP 状态码 → 用户能看懂的话（草案 §6） */
export function describeHttpError(status: number, body: string): string {
  const brief = String(body ?? '').replace(/\s+/g, ' ').slice(0, 200)
  if (status === 401 || status === 403) return 'API Key 无效或没有权限'
  if (status === 404) return '接口地址不对（检查 base_url，通常要以 /v1 结尾）'
  if (status === 429) return `请求过于频繁或额度不足${brief ? '：' + brief : ''}`
  if (status >= 500) return `模型服务暂时不可用（${status}）`
  return `请求失败（${status}）${brief ? '：' + brief : ''}`
}

// ---------- v1.6 答疑（弹窗答案态「不懂，问一下」）----------
//
// 铁律：**单问单答**。每次只把「题干 + 答案 + 解析 + 这一问」发给模型，
// 不带任何历史对话 —— 一旦带历史，弹窗就会从"答完就关"退化成聊天窗，
// token 成本也不再可控（见交接文档 §10 的范围红线）。

/** 学生这一问的长度上限（再长就是让模型做题了，不是答疑） */
export const ASK_QUESTION_LIMIT = 200
/** 回答的兜底截断上限（prompt 里要求 300 字，这里留一点余量给"读题"那一行） */
export const ASK_ANSWER_LIMIT = 420
/**
 * 答疑专用的采样温度：比出题（0.4）高一点，让表达更活；
 * 但不上 0.7+ —— 那开始编造定理和数字了。
 */
export const ASK_TEMPERATURE = 0.55

export interface AskContext {
  content: string
  answer: string
  analysis: string
}

export function truncateQuestion(question: string, limit = ASK_QUESTION_LIMIT): string {
  const q = String(question ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return q.length <= limit ? q : q.slice(0, limit) + '…'
}

/**
 * 答疑 prompt。
 *
 * 2026-12-05 用户试用后提了两条：**先读题再答**、**通俗有趣但不失专业**。
 * 所以这里拆成两步（读题 / 答疑），并把"通俗"和"专业"的边界写死 ——
 * 模型对"有趣"的理解很容易滑向卖萌和段子，那不叫通俗，那叫废话。
 *
 * 仍然守住：不重讲整题、不出题、不反问、不确定就说不确定。
 */
export function buildAskPrompt(ctx: AskContext, question: string): string {
  const q = truncateQuestion(question)
  if (!q) throw new Error('问题不能为空')
  const answer = String(ctx.answer ?? '').trim() || '（无）'
  const analysis = String(ctx.analysis ?? '').trim() || '（无）'
  return [
    '你是一个很会讲题的学生助教。现在有个同学刚复习完这道题，答案和解析都看过了，但还有一处没想通。',
    '下面有这道题的题目、答案、解析，以及他问的那一个问题。请按两步回答，不要跳步，也不要反过来问他。',
    '',
    '【第一步 · 读题】一行，用你自己的话点出这道题的关键条件（或最容易看错的地方）。',
    '这一行的作用是让同学确认你真的读懂了这道题，而不是在背通用套话。',
    '',
    '【第二步 · 答疑】只回答他问的这一问，满足下面四条：',
    '1. 通俗：先讲人话。抽象的地方给一个生活化的类比或小例子，术语一出现就顺手解释半句。',
    '   注意："通俗"指的是让人一下就懂，不是卖萌、不是讲段子、不是堆感叹号。',
    '2. 专业：结论必须站得住。不能为了生动牺牲准确性；涉及条件、边界、特例时要说清楚。',
    '   不确定的地方直接说"我不确定"，不要编定理、编数字。',
    '3. 简短：整段 3–5 行、不超过 300 字。能一句话说清就一句话。',
    '4. 不重讲整道题、不出题、不反问；如果题目本身有错（答案和解析矛盾、答案不对），',
    '   直接指出错在哪、正确的是什么。',
    '',
    `题目：${String(ctx.content ?? '').trim()}`,
    `答案：${answer}`,
    `解析：${analysis}`,
    '',
    `他问的是：${q}`
  ].join('\n')
}

/**
 * 模型回话 → 能直接贴到界面上的纯文本。
 * 模型对答疑很爱加"好的，你的问题可以这样理解："这种开场，也爱套 ```围栏，都得剥掉。
 */
export function normalizeAnswer(reply: string, limit = ASK_ANSWER_LIMIT): string {
  let text = String(reply ?? '')
    .replace(/\r\n?/g, '\n')
    .trim()
  // 整段被围栏包住（或围栏占了绝大部分）时剥掉围栏本身
  const fence = text.match(/^```[a-zA-Z]*\n?([\s\S]*?)\n?```$/m)
  if (fence) text = fence[1].trim()
  // 模型的开场白：只在它独占第一行（文本开头）时删，避免误伤正文
  text = text.replace(/^(?:好的|当然|没问题)[，,、][^\n]*\n+/, '')
  // 多余空行压成一个
  text = text.replace(/\n{3,}/g, '\n\n').trim()
  if (!text) throw new Error('模型没有给出回答，可以再问一次')
  if (text.length > limit) text = text.slice(0, limit) + '…'
  return text
}

