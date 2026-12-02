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
