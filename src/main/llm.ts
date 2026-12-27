// v1.4.0 AI 出题：唯一出网的地方（草案 §5）。
//
// 设计约束：
//   - 只依赖 OpenAI 兼容接口的最小公共面（model + messages），不绑厂商
//   - 失败分类要能直接给用户看（describeHttpError），且任何失败都不写库
//   - 网络错误 / 5xx 重试 1 次；4xx 不重试（key 错、余额不足，重试没意义）
//
// ⚠️ 只允许主进程 import：这里会用 API Key。

import {
  ASK_ANSWER_LIMIT,
  ASK_TEMPERATURE,
  GRADE_TEMPERATURE,
  LLM_COUNT_DEFAULT,
  LLM_TEMPERATURE,
  LLM_TIMEOUT_MS,
  buildAskPrompt,
  buildGradePrompt,
  buildPrompt,
  describeHttpError,
  extractJson,
  normalizeAnswer,
  normalizeGradeReply,
  normalizeQuestions,
  truncateNote,
  truncateQuestion
} from '../shared/llmParse.ts'
import type { AskContext } from '../shared/llmParse.ts'
import type { GradeResult, LlmQuestion } from '../shared/types.ts'

export interface LlmConfig {
  baseUrl: string
  apiKey: string
  model: string
  count: number
}

export interface GenerateResult {
  questions: LlmQuestion[]
  /** 笔记超长被截断（预览顶部要提示） */
  truncated: boolean
  /** 实际喂给模型的字符数 */
  bodyChars: number
}

interface RequestOptions {
  timeoutMs?: number
  /** 测试注入点：默认用全局 fetch */
  fetchImpl?: typeof fetch
  /** 测试时可关掉重试，避免用例变慢 */
  retry?: boolean
  /** 采样温度覆盖（答疑比出题高一点，见 ASK_TEMPERATURE） */
  temperature?: number
}

/** base_url → chat/completions 端点（允许用户填到 /v1 或直接填完整地址） */
export function chatEndpoint(baseUrl: string): string {
  const b = String(baseUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (!b) throw new Error('还没有配置接口地址')
  if (/\/chat\/completions$/i.test(b)) return b
  return `${b}/chat/completions`
}

function isRetryable(e: unknown): boolean {
  const status = (e as { status?: number })?.status
  if (typeof status === 'number') return status >= 500 // 4xx 不重试：重试也不会好
  return true // 网络层/超时
}

async function requestOnce(cfg: LlmConfig, prompt: string, opts: RequestOptions): Promise<string> {
  const url = chatEndpoint(cfg.baseUrl)
  const doFetch = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? LLM_TIMEOUT_MS
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)

  try {
    let res: Response
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: opts.temperature ?? LLM_TEMPERATURE,
          messages: [{ role: 'user', content: prompt }]
        }),
        signal: ctrl.signal
      })
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒），可以再试一次`)
      throw new Error(`连接失败：${(e as Error)?.message ?? '网络不可达'}（检查 base_url 与网络）`)
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const err = new Error(describeHttpError(res.status, text)) as Error & { status?: number }
      err.status = res.status
      throw err
    }

    let data: unknown
    try {
      data = await res.json()
    } catch {
      throw new Error('接口返回的不是 JSON（确认 base_url 指向 OpenAI 兼容服务）')
    }
    const content = (data as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) throw new Error('模型返回为空，可以再试一次')
    return content
  } finally {
    clearTimeout(timer)
  }
}

/** 一次完整调用（含最多 1 次重试） */
export async function completeChat(cfg: LlmConfig, prompt: string, opts: RequestOptions = {}): Promise<string> {
  const allowRetry = opts.retry !== false
  try {
    return await requestOnce(cfg, prompt, opts)
  } catch (e) {
    if (!allowRetry || !isRetryable(e)) throw e
    return requestOnce(cfg, prompt, opts)
  }
}

/** 笔记正文 → 可信题目数组（清洗失败会抛可读错误，绝不返回半成品） */
export async function generateQuestions(
  cfg: LlmConfig,
  fileName: string,
  body: string,
  opts: RequestOptions = {}
): Promise<GenerateResult> {
  const { body: text, truncated } = truncateNote(body)
  if (!text) throw new Error('笔记是空的，没有可出题的内容')
  const count = Math.round(cfg.count) || LLM_COUNT_DEFAULT
  const prompt = buildPrompt(fileName, text, count)
  const reply = await completeChat(cfg, prompt, opts)
  const questions = normalizeQuestions(extractJson(reply), count)
  return { questions, truncated, bodyChars: text.length }
}

/**
 * v1.6 答疑：单问单答，上下文只有「题干 + 答案 + 解析 + 这一问」。
 * 与出题共用 completeChat（超时/重试/错误分级的规矩一模一样），不要另写请求层。
 * 温度比出题高：答疑是"讲清楚"，出题是"别瞎编"。
 */
export async function askQuestion(
  cfg: LlmConfig,
  ctx: AskContext,
  question: string,
  opts: RequestOptions = {}
): Promise<{ answer: string }> {
  const q = truncateQuestion(question)
  if (!q) throw new Error('问题不能为空')
  const prompt = buildAskPrompt(ctx, q)
  const reply = await completeChat(cfg, prompt, { temperature: ASK_TEMPERATURE, ...opts })
  return { answer: normalizeAnswer(reply, ASK_ANSWER_LIMIT) }
}

/**
 * v1.10 简答题评分：把「题目 + 标准答案 + 解析 + 学生答案」发给模型，换回可信的 0–10 分结果。
 * 与出题/答疑共用 completeChat；温度 0.2，尽量稳定；任何失败都不写库（自评由渲染层收到结果后再调 rate）。
 */
export async function gradeAnswer(
  cfg: LlmConfig,
  ctx: AskContext,
  studentAnswer: string,
  opts: RequestOptions = {}
): Promise<GradeResult> {
  const prompt = buildGradePrompt(ctx, studentAnswer)
  const reply = await completeChat(cfg, prompt, { temperature: GRADE_TEMPERATURE, ...opts })
  return normalizeGradeReply(reply)
}
