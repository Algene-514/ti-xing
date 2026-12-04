// v1.4.0 AI 出题断言：模型输出清洗（纯函数）+ 请求层（本地 mock 服务，不碰外网）
// 运行：node test/llm.test.ts

import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import {
  ASK_ANSWER_LIMIT,
  ASK_QUESTION_LIMIT,
  ASK_TEMPERATURE,
  LLM_BODY_LIMIT,
  LLM_COUNT_MAX,
  buildAskPrompt,
  buildPrompt,
  describeHttpError,
  extractJson,
  normalizeAnswer,
  normalizeQuestions,
  truncateNote,
  truncateQuestion
} from '../src/shared/llmParse.ts'
import { askQuestion, chatEndpoint, completeChat, generateQuestions } from '../src/main/llm.ts'

let passed = 0
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}`)
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  }
}

const cfg = { baseUrl: 'http://127.0.0.1:0/v1', apiKey: 'sk-test', model: 'test-model', count: 3 }

// ---------- 端点拼接 ----------

await test('chatEndpoint：/v1 结尾自动补 chat/completions', () => {
  assert.equal(chatEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(chatEndpoint('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(
    chatEndpoint('https://x.com/v1/chat/completions'),
    'https://x.com/v1/chat/completions',
    '已经是完整地址就不要重复拼'
  )
  assert.throws(() => chatEndpoint(''))
})

// ---------- 响应清洗 ----------

await test('extractJson：剥 ```json 围栏', () => {
  const raw = '```json\n{"questions":[{"content":"A"}]}\n```'
  assert.deepEqual(extractJson(raw), { questions: [{ content: 'A' }] })
})

await test('extractJson：前后有寒暄也能挖出来', () => {
  const raw = '好的，以下是题目：\n{"questions":[{"content":"A"}]}\n希望有帮助！'
  assert.deepEqual(extractJson(raw), { questions: [{ content: 'A' }] })
})

await test('extractJson：没有 JSON / 坏 JSON 抛可读错误', () => {
  assert.throws(() => extractJson('抱歉，我无法完成'), /没有 JSON/)
  assert.throws(() => extractJson('{"questions": [,]}'), /不是合法 JSON/)
})

await test('normalizeQuestions：丢空题、补缺失字段、截断超量', () => {
  const raw = {
    questions: [
      { content: 'Q1', answer: 'A1' },
      { content: '   ' },
      { content: 'Q3', answer: 'A3', analysis: 'R3' },
      { content: 'Q4', answer: 'A4' },
      { content: 'Q5', answer: 'A5' }
    ]
  }
  const out = normalizeQuestions(raw, 3)
  assert.equal(out.length, 3)
  assert.deepEqual(out[0], { content: 'Q1', answer: 'A1', analysis: '' })
  assert.deepEqual(out[1], { content: 'Q3', answer: 'A3', analysis: 'R3' })
  assert.equal(out[2].content, 'Q4')
})

await test('normalizeQuestions：没有 questions 或全空 → 抛错', () => {
  assert.throws(() => normalizeQuestions({ items: [] }, 5), /没有 questions/)
  assert.throws(() => normalizeQuestions({ questions: [{ content: '' }] }, 5), /没有产出有效题目/)
  assert.throws(() => normalizeQuestions(null, 5), /没有 questions/)
})

await test('normalizeQuestions：上限受 LLM_COUNT_MAX 约束', () => {
  const many = { questions: Array.from({ length: 30 }, (_, i) => ({ content: `Q${i}`, answer: 'A' })) }
  assert.equal(normalizeQuestions(many, 99).length, LLM_COUNT_MAX)
})

await test('buildPrompt：包含题数与笔记标题，且明确要求自包含', () => {
  const p = buildPrompt('高数-极限.md', '正文', 4)
  assert.match(p, /出 4 道题/)
  assert.match(p, /高数-极限\.md/)
  assert.match(p, /自包含/)
  assert.match(p, /禁止出现"上文"/)
})

await test('truncateNote：超长截断并标记', () => {
  const short = truncateNote('短笔记')
  assert.equal(short.truncated, false)
  const long = truncateNote('字'.repeat(LLM_BODY_LIMIT + 100))
  assert.equal(long.truncated, true)
  assert.equal(long.body.length, LLM_BODY_LIMIT)
})

await test('describeHttpError：常见状态码给人话', () => {
  assert.match(describeHttpError(401, ''), /Key 无效/)
  assert.match(describeHttpError(403, ''), /Key 无效/)
  assert.match(describeHttpError(404, ''), /base_url/)
  assert.match(describeHttpError(429, 'quota'), /额度不足/)
  assert.match(describeHttpError(503, ''), /暂时不可用/)
})

// ---------- 请求层（本地 mock 服务） ----------

interface MockState {
  hits: number
}

async function startMock(handler: (state: MockState, body: unknown) => { status: number; json?: unknown; text?: string }) {
  const state: MockState = { hits: 0 }
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      state.hits++
      let parsed: unknown = null
      try {
        parsed = JSON.parse(raw)
      } catch {
        /* ignore */
      }
      const out = handler(state, parsed)
      res.statusCode = out.status
      res.setHeader('Content-Type', 'application/json')
      res.end(out.text ?? JSON.stringify(out.json ?? {}))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  return { server, state, port }
}

const close = (server: Server) => new Promise<void>((r) => server.close(() => r()))

await test('completeChat：成功取回 content，请求体带 model 与 temperature', async () => {
  let seen: any = null
  const { server, port } = await startMock((_s, body) => {
    seen = body
    return { status: 200, json: { choices: [{ message: { content: '{"questions":[]}' } }] } }
  })
  try {
    const text = await completeChat({ ...cfg, baseUrl: `http://127.0.0.1:${port}/v1` }, 'hello')
    assert.equal(text, '{"questions":[]}')
    assert.equal(seen.model, 'test-model')
    assert.equal(seen.temperature, 0.4)
    assert.equal(seen.messages[0].role, 'user')
    assert.equal(seen.messages[0].content, 'hello')
  } finally {
    await close(server)
  }
})

await test('completeChat：401 不重试，抛 Key 无效', async () => {
  const { server, state, port } = await startMock(() => ({ status: 401, json: { error: 'bad key' } }))
  try {
    await assert.rejects(
      () => completeChat({ ...cfg, baseUrl: `http://127.0.0.1:${port}/v1` }, 'x'),
      /Key 无效/
    )
    assert.equal(state.hits, 1, '4xx 不该重试')
  } finally {
    await close(server)
  }
})

await test('completeChat：5xx 自动重试一次', async () => {
  const { server, state, port } = await startMock((s) =>
    s.hits === 1
      ? { status: 500, json: {} }
      : { status: 200, json: { choices: [{ message: { content: 'ok' } }] } }
  )
  try {
    const text = await completeChat({ ...cfg, baseUrl: `http://127.0.0.1:${port}/v1` }, 'x')
    assert.equal(text, 'ok')
    assert.equal(state.hits, 2)
  } finally {
    await close(server)
  }
})

await test('completeChat：连不上 → 可读错误', async () => {
  // 用一个几乎肯定没人监听的端口
  await assert.rejects(
    () => completeChat({ ...cfg, baseUrl: 'http://127.0.0.1:9/v1' }, 'x', { retry: false, timeoutMs: 2000 }),
    /连接失败|超时/
  )
})

await test('completeChat：超时报超时，不挂死', async () => {
  const { server, port } = await startMock(() => {
    // 永不返回：靠客户端 AbortController 结束
    return { status: 200, json: {} }
  })
  const slow = createServer(() => {
    /* 不响应 */
  })
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', () => r()))
  const slowPort = (slow.address() as { port: number }).port
  try {
    await assert.rejects(
      () => completeChat({ ...cfg, baseUrl: `http://127.0.0.1:${slowPort}/v1` }, 'x', { retry: false, timeoutMs: 300 }),
      /超时/
    )
  } finally {
    await close(slow)
    await close(server)
  }
})

await test('generateQuestions：端到端（mock 返回围栏 JSON）', async () => {
  const { server, port } = await startMock(() => ({
    status: 200,
    json: {
      choices: [
        {
          message: {
            content: '```json\n{"questions":[{"content":"极限是什么","answer":"趋近值","analysis":"定义"}]}\n```'
          }
        }
      ]
    }
  }))
  try {
    const r = await generateQuestions({ ...cfg, baseUrl: `http://127.0.0.1:${port}/v1`, count: 3 }, 'a.md', '笔记正文')
    assert.equal(r.questions.length, 1)
    assert.equal(r.questions[0].content, '极限是什么')
    assert.equal(r.truncated, false)
    assert.ok(r.bodyChars > 0)
  } finally {
    await close(server)
  }
})

await test('generateQuestions：空笔记直接拒绝，不发请求', async () => {
  const { server, state, port } = await startMock(() => ({ status: 200, json: {} }))
  try {
    await assert.rejects(
      () => generateQuestions({ ...cfg, baseUrl: `http://127.0.0.1:${port}/v1` }, 'a.md', '   '),
      /笔记是空的/
    )
    assert.equal(state.hits, 0)
  } finally {
    await close(server)
  }
})

// ---------- v1.6 答疑 ----------

await test('buildAskPrompt：带题目三件套 + 这一问；读题在心里做，不许输出', () => {
  const p = buildAskPrompt(
    { content: '洛必达适用条件', answer: '0/0 或 ∞/∞ 型', analysis: '否则不能分别求导' },
    '为什么不能直接求导？'
  )
  assert.ok(p.includes('洛必达适用条件'))
  assert.ok(p.includes('0/0 或 ∞/∞ 型'))
  assert.ok(p.includes('否则不能分别求导'))
  assert.ok(p.includes('为什么不能直接求导？'))
  assert.ok(p.includes('先在心里把题目读一遍'), '读题要内化（v1.6.2：用户嫌显式读题啰嗦）')
  assert.ok(p.includes('不要写出来'), '读题的判断不准输出到屏幕')
  assert.ok(!p.includes('第一步'), '不许再要求分两步输出')
  assert.ok(p.includes('只输出答案正文') && p.includes('不要复述题目'), '只留答案正文')
  assert.ok(p.includes('150'), '字数上限压到 150')
  assert.ok(p.includes('通俗') && p.includes('专业'), '通俗 + 专业并重')
  assert.ok(p.includes('卖萌'), '把"有趣"的边界写死，否则模型会去讲段子')
})

await test('buildAskPrompt：空解析写（无）；空问题抛错', () => {
  const p = buildAskPrompt({ content: 'C', answer: 'A', analysis: '' }, 'Q')
  assert.ok(p.includes('解析：（无）'))
  assert.throws(() => buildAskPrompt({ content: 'C', answer: 'A', analysis: '' }, '   '), /问题不能为空/)
})

await test('truncateQuestion：压缩空白并按上限截断', () => {
  assert.equal(truncateQuestion('  a\n\n b  '), 'a b')
  const t = truncateQuestion('x'.repeat(ASK_QUESTION_LIMIT + 100))
  assert.equal(t.length, ASK_QUESTION_LIMIT + 1)
  assert.ok(t.endsWith('…'))
})

await test('normalizeAnswer：剥围栏、去开场白、压空行', () => {
  assert.equal(normalizeAnswer('```\n因为导数存在\n```'), '因为导数存在')
  assert.equal(normalizeAnswer('好的，这样理解：\n因为导数存在'), '因为导数存在')
  assert.equal(normalizeAnswer('第一行\n\n\n\n第二行'), '第一行\n\n第二行')
})

await test('normalizeAnswer：模型硬要贴【第一步·读题】之类的小标题也要剥掉（v1.6.2）', () => {
  const reply = '【第一步 · 读题】关键是狭义/广义软件之分。\n\n【第二步 · 答疑】程序集合就是指可执行的代码本身。'
  const out = normalizeAnswer(reply)
  assert.ok(!out.includes('【'), '方括号小标题必须消失')
  assert.ok(!out.includes('读题') && !out.includes('答疑'), '小标题字样必须消失')
  assert.ok(out.includes('可执行的代码本身'), '正文保留')
  assert.equal(normalizeAnswer('答疑：因为 0/0 才是不定式'), '因为 0/0 才是不定式')
  assert.equal(normalizeAnswer('第二步：先看定义域'), '先看定义域')
})

await test('normalizeAnswer：超长截断；空回复抛错', () => {
  const out = normalizeAnswer('y'.repeat(ASK_ANSWER_LIMIT + 200))
  assert.equal(out.length, ASK_ANSWER_LIMIT + 1)
  assert.ok(out.endsWith('…'))
  assert.throws(() => normalizeAnswer('   '), /没有给出回答/)
})

await test('askQuestion：端到端，只发一次请求（不带历史），温度比出题高', async () => {
  let body: any = null
  const { server, state, port } = await startMock((_s, b) => {
    body = b
    return {
      status: 200,
      json: { choices: [{ message: { content: '好的，你的问题可以这样理解：\n因为 0/0 时两个函数都趋近 0。' } }] }
    }
  })
  try {
    const r = await askQuestion(
      { ...cfg, baseUrl: `http://127.0.0.1:${port}/v1` },
      { content: 'C', answer: 'A', analysis: 'R' },
      '为什么？'
    )
    assert.equal(r.answer, '因为 0/0 时两个函数都趋近 0。')
    assert.equal(state.hits, 1, '答疑只发一次请求')
    assert.equal(body?.temperature, ASK_TEMPERATURE, '答疑用 ASK_TEMPERATURE（0.55），不是出题的 0.4')
    assert.ok(
      String(body?.messages?.[0]?.content ?? '').includes('先在心里把题目读一遍'),
      '发出去的 prompt 要求"心里读题、不输出"'
    )
  } finally {
    await close(server)
  }
})

await test('askQuestion：空问题不发请求', async () => {
  const { server, state, port } = await startMock(() => ({ status: 200, json: {} }))
  try {
    await assert.rejects(
      () => askQuestion({ ...cfg, baseUrl: `http://127.0.0.1:${port}/v1` }, { content: 'C', answer: 'A', analysis: '' }, '  '),
      /问题不能为空/
    )
    assert.equal(state.hits, 0)
  } finally {
    await close(server)
  }
})


console.log(`\n全部 ${passed} 条断言通过`)
