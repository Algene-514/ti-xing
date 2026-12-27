// v1.10：围栏代码块的语法高亮（纯函数、零依赖、可单测）
//
// 为什么手写而不是引 highlight.js / prism：
//   - 应用离线、bundle 越小越好；这里只需覆盖学习笔记里常见的语言
//   - 输出带类型的 token 数组，由 React 渲染成 <span class="tok-xxx">，不碰 innerHTML
//   - 不认识的 ```lang 保持纯文本，绝不猜
//
// 支持：python / c / cpp / java / javascript / typescript / go / rust / sql / bash / json。

export type CodeTokenType =
  | 'plain'
  | 'keyword'
  | 'builtin'
  | 'string'
  | 'comment'
  | 'number'
  | 'function'
  | 'preproc'
  | 'variable'
  | 'property'

export interface CodeToken {
  type: CodeTokenType
  text: string
}

interface LangDef {
  caseInsensitive?: boolean
  keywords: Set<string>
  builtins?: Set<string>
  lineComments: string[]
  blockComments: [string, string][]
  strings: string[]
  tripleQuotes?: boolean
  preproc?: boolean
  bashVars?: boolean
  json?: boolean
}

const words = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean))

const C_KEYWORDS =
  'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while _Bool _Complex _Imaginary'
const C_BUILTINS = 'printf scanf malloc free memcpy memset strlen size_t NULL true false stdout stderr stdin'

const LANGS: Record<string, LangDef> = {
  python: {
    keywords: words(
      'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case'
    ),
    builtins: words(
      'print len range str int float bool list dict set tuple input open sum min max enumerate zip map filter sorted abs any all isinstance type super Exception ValueError TypeError KeyError IndexError self cls'
    ),
    lineComments: ['#'],
    blockComments: [],
    strings: ['"', "'"],
    tripleQuotes: true
  },
  c: {
    keywords: words(C_KEYWORDS),
    builtins: words(C_BUILTINS),
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: ['"', "'"],
    preproc: true
  },
  cpp: {
    keywords: words(
      `${C_KEYWORDS} alignas alignof and and_eq asm bitand bitor bool catch char8_t char16_t char32_t class compl concept consteval constexpr constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export false friend mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public reinterpret_cast requires static_assert static_cast template this thread_local throw true try typeid typename using virtual wchar_t xor xor_eq std`
    ),
    builtins: words(`${C_BUILTINS} cout cin cerr endl string vector map set unordered_map unordered_set pair make_pair move swap getline`),
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: ['"', "'"],
    preproc: true
  },
  java: {
    keywords: words(
      'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed permits yield true false null'
    ),
    builtins: words(
      'String System out println printf Math Integer Long Double Boolean Character ArrayList HashMap HashSet List Map Set Scanner Object'
    ),
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: ['"', "'"]
  },
  javascript: {
    keywords: words(
      'async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield true false null undefined'
    ),
    builtins: words(
      'console window document JSON Math Object Array String Number Boolean Promise Set Map WeakMap WeakSet Date RegExp Error fetch require module exports process'
    ),
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: ['"', "'", '`']
  },
  typescript: {
    keywords: words(
      'async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield interface type enum implements private public protected readonly declare namespace abstract as keyof infer satisfies unknown any never boolean number string symbol bigint undefined true false null'
    ),
    builtins: words(
      'console window document JSON Math Object Array String Number Boolean Promise Set Map WeakMap WeakSet Date RegExp Error fetch require module exports process'
    ),
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: ['"', "'", '`']
  },
  go: {
    keywords: words(
      'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'
    ),
    builtins: words(
      'fmt len cap make new append copy delete panic recover print println string int int8 int16 int32 int64 uint uint64 float32 float64 bool byte rune error nil true false'
    ),
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: ['"', "'", '`']
  },
  rust: {
    keywords: words(
      'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while'
    ),
    builtins: words(
      'String Vec Option Some None Result Ok Err Box println println format vec std i8 i16 i32 i64 u8 u16 u32 u64 usize isize f32 f64 bool char str assert'
    ),
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: ['"', "'"]
  },
  sql: {
    caseInsensitive: true,
    keywords: words(
      'select from where and or not in is null like between insert into values update set delete create table alter drop index view join left right inner outer full on group by order having limit offset distinct as union all case when then else end primary key foreign references default check unique exists count sum avg min max cast coalesce true false'
    ),
    builtins: words('int integer varchar char text date datetime timestamp boolean primary key'),
    lineComments: ['--'],
    blockComments: [['/*', '*/']],
    strings: ["'"]
  },
  bash: {
    keywords: words('if then else elif fi for while until do done case esac function in select time break continue return exit'),
    builtins: words('cd echo export local readonly unset set source alias printf read test true false pwd mkdir rm cp mv ls grep sed awk'),
    lineComments: ['#'],
    blockComments: [],
    strings: ['"', "'"],
    bashVars: true
  },
  json: {
    keywords: words('true false null'),
    lineComments: [],
    blockComments: [],
    strings: ['"'],
    json: true
  }
}

const ALIASES: Record<string, string> = {
  python: 'python',
  py: 'python',
  python3: 'python',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  java: 'java',
  js: 'javascript',
  jsx: 'javascript',
  javascript: 'javascript',
  node: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  typescript: 'typescript',
  go: 'go',
  golang: 'go',
  rs: 'rust',
  rust: 'rust',
  sql: 'sql',
  mysql: 'sql',
  sqlite: 'sql',
  postgres: 'sql',
  postgresql: 'sql',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  json: 'json'
}

/** 围栏语言标签 → 规范语言名；不支持的语言返回 null（调用方按纯文本显示） */
export function resolveLang(lang?: string): string | null {
  const key = String(lang ?? '')
    .trim()
    .toLowerCase()
  if (!key) return null
  return ALIASES[key] ?? null
}

const IDENT_START = /[\p{L}_$]/u
const IDENT_PART = /[\p{L}\p{N}_$]/u

/** 把一段代码切成带类型的 token；拼接所有 token.text 必须 === 原文 */
export function highlightCode(code: string, lang?: string): CodeToken[] {
  const raw = String(code ?? '')
  if (!raw) return []
  const name = resolveLang(lang)
  const def = name ? LANGS[name] : null
  if (!def) return [{ type: 'plain', text: raw }]

  const out: CodeToken[] = []
  let plain = ''
  const flush = (): void => {
    if (plain) {
      out.push({ type: 'plain', text: plain })
      plain = ''
    }
  }
  const push = (type: CodeTokenType, text: string): void => {
    flush()
    out.push({ type, text })
  }

  const n = raw.length
  let i = 0
  while (i < n) {
    const ch = raw[i]

    // C/C++ 预处理指令：行首（允许前导空白）的 # 到行尾
    if (def.preproc && ch === '#') {
      let k = i - 1
      while (k >= 0 && raw[k] !== '\n' && (raw[k] === ' ' || raw[k] === '\t')) k--
      if (k < 0 || raw[k] === '\n') {
        let end = raw.indexOf('\n', i)
        if (end < 0) end = n
        push('preproc', raw.slice(i, end))
        i = end
        continue
      }
    }

    // Python 三引号字符串（必须早于单引号判断）
    if (def.tripleQuotes && (ch === '"' || ch === "'") && raw.startsWith(ch + ch + ch, i)) {
      const close = ch + ch + ch
      const found = raw.indexOf(close, i + 3)
      const end = found < 0 ? n : found + 3
      push('string', raw.slice(i, end))
      i = end
      continue
    }

    // 字符串
    if (def.strings.includes(ch)) {
      const quote = ch
      let j = i + 1
      let closed = false
      while (j < n) {
        const c = raw[j]
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === quote) {
          j++
          closed = true
          break
        }
        if (c === '\n' && quote !== '`') break
        j++
      }
      const text = raw.slice(i, j)
      let type: CodeTokenType = 'string'
      if (def.json && quote === '"') {
        let k = closed ? j : n
        while (k < n && (raw[k] === ' ' || raw[k] === '\t')) k++
        if (raw[k] === ':') type = 'property'
      }
      push(type, text)
      i = j
      continue
    }

    // 块注释
    let handled = false
    for (const [open, close] of def.blockComments) {
      if (raw.startsWith(open, i)) {
        const found = raw.indexOf(close, i + open.length)
        const end = found < 0 ? n : found + close.length
        push('comment', raw.slice(i, end))
        i = end
        handled = true
        break
      }
    }
    if (handled) continue

    // 行注释
    for (const prefix of def.lineComments) {
      if (raw.startsWith(prefix, i)) {
        let end = raw.indexOf('\n', i + prefix.length)
        if (end < 0) end = n
        push('comment', raw.slice(i, end))
        i = end
        handled = true
        break
      }
    }
    if (handled) continue

    // Bash 变量：$VAR / ${VAR} / $1
    if (def.bashVars && ch === '$') {
      const m = /^\$(?:\{[^}\n]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?*!$-])/.exec(raw.slice(i))
      if (m) {
        push('variable', m[0])
        i += m[0].length
        continue
      }
    }

    // 数字
    if (ch >= '0' && ch <= '9') {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?[\d_]+)?)/.exec(raw.slice(i))
      if (m) {
        push('number', m[0])
        i += m[0].length
        continue
      }
    }

    // 标识符 / 关键字 / 内置名 / 函数调用
    if (IDENT_START.test(ch)) {
      let j = i + 1
      while (j < n && IDENT_PART.test(raw[j])) j++
      const word = raw.slice(i, j)
      const key = def.caseInsensitive ? word.toLowerCase() : word
      if (def.keywords.has(key)) {
        push('keyword', word)
        i = j
        continue
      }
      if (def.builtins?.has(key)) {
        push('builtin', word)
        i = j
        continue
      }
      let k = j
      while (k < n && (raw[k] === ' ' || raw[k] === '\t')) k++
      if (raw[k] === '(') {
        push('function', word)
        i = j
        continue
      }
      plain += word
      i = j
      continue
    }

    plain += ch
    i++
  }
  flush()
  if (out.length === 0) out.push({ type: 'plain', text: raw })
  return out
}
