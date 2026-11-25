// v1.2.1 打包产物验证：顶部两个数字输入存在且 type=number；改值/非法值行为正确
const port = process.argv[2] || '9448'
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = list.find((t) => t.url.includes('index.html'))
if (!page) {
  console.error('没有找到主窗口页面')
  process.exit(1)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
const pending = new Map()
let seq = 0
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  const cb = pending.get(m.id)
  if (cb) {
    pending.delete(m.id)
    cb(m)
  }
}
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = rej
})

function evalJs(expression) {
  const id = ++seq
  return new Promise((resolve) => {
    pending.set(id, (m) => resolve(m.result?.result?.value))
    ws.send(
      JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true }
      })
    )
  })
}

const setInput = (idx, val) => `(async () => {
  const input = document.querySelectorAll('.ctl input.num-input')[${idx}]
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  input.focus()
  setter.call(input, '${val}')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  // 窗口未激活时 input.blur() 不产生事件，显式派发 focusout/blur 走 React onBlur
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  input.dispatchEvent(new FocusEvent('blur', { bubbles: false }))
  await new Promise((r) => setTimeout(r, 900))
  const s = await window.tixing.getSettings()
  return JSON.stringify({
    value: input.value,
    intervalMin: s.data.intervalMin,
    retention: s.data.retention,
    toast: (document.querySelector('.toast')?.textContent || '').trim()
  })
})()`

let pass = 0
function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    console.error(`  ✗ ${name} → ${detail}`)
  }
}

// 1. 控件形态
const shape = JSON.parse(
  await evalJs(`JSON.stringify({
    count: document.querySelectorAll('.ctl input.num-input').length,
    types: [...document.querySelectorAll('.ctl input.num-input')].map((i) => i.type),
    values: [...document.querySelectorAll('.ctl input.num-input')].map((i) => i.value)
  })`)
)
check('两个 .num-input 输入框', shape.count === 2, JSON.stringify(shape))
check('都是 type=number', shape.types.every((t) => t === 'number'), JSON.stringify(shape.types))

// 输入框显示的就是当前设置值（不绑定 90/85，测试库可能残留非默认值）
const cur = JSON.parse(await evalJs(`(async () => JSON.stringify((await window.tixing.getSettings()).data))()`))
check(
  '输入框与当前设置一致',
  shape.values[0] === String(cur.intervalMin) && shape.values[1] === String(Math.round(cur.retention * 100)),
  `${JSON.stringify(shape.values)} vs ${cur.intervalMin}/${cur.retention}`
)

// 2. 合法值：间隔 45 生效
let r = JSON.parse(await evalJs(setInput(0, 45)))
check('间隔输入 45 → 生效', r.intervalMin === 45 && r.value === '45', JSON.stringify(r))

// 3. 非法值：间隔 9 回退
r = JSON.parse(await evalJs(setInput(0, 9)))
check('间隔输入 9 → 回退为 45 并提示', r.intervalMin === 45 && r.value === '45' && r.toast.includes('10–240'), JSON.stringify(r))

// 4. 非法值：间隔小数 90.5 回退
r = JSON.parse(await evalJs(setInput(0, '90.5')))
check('间隔输入 90.5 → 回退', r.intervalMin === 45 && r.value === '45', JSON.stringify(r))

// 5. 合法值：保持率 92% 生效
r = JSON.parse(await evalJs(setInput(1, 92)))
check('保持率输入 92 → 存 0.92', r.retention === 0.92 && r.value === '92', JSON.stringify(r))

// 6. 非法值：保持率 100 回退
r = JSON.parse(await evalJs(setInput(1, 100)))
check('保持率输入 100 → 回退为 92 并提示', r.retention === 0.92 && r.value === '92' && r.toast.includes('60–99'), JSON.stringify(r))

ws.close()
console.log(`\n${pass}/8 ✅ v1.2.1 自定义设置在打包产物里可用`)
process.exit(pass === 8 ? 0 : 1)
