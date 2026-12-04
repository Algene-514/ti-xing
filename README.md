# 题醒 (Tixing)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> 到点锁屏，逼你答几道到期的题，答完立刻还你电脑。

**当前版本 v1.7.1** · 2026-12-05 · Windows（便携绿色版 + NSIS 安装包）

<p align="center">
  <img src="docs/screenshot-main.png" alt="主窗口：题库列表、题目详情与状态栏" width="100%" />
</p>

桌面常驻的间隔重复复习工具。它不是又一个 Anki，也不打算做学习平台——**只做一件事：按记忆曲线，在你最需要的那 3 秒里出现，答完就走。**

```
到点啦
  └─ 右上角闪一个 3 秒小条：不抢焦点、不拦鼠标、不社死
       ├─ 按 Esc / 点一下 → 顺延 10 分钟
       └─ 不管它 → 全屏弹窗：题面 → 空格看答案 → 1/2/3 自评 → 下一题
```

## 这是什么

- **锁屏式复习**：到点弹一块全屏窗（只遮鼠标所在的那块屏），答完自动关；
- **自己录的题才有用**：手动录题、或从 Markdown / Obsidian 批量导入；
- **记忆算法驱动**：DSR 模型（稳定度 S / 难度 D / 可提取性 R），决定每道题下一次什么时候出现；
- **纯本地**：SQLite 单文件，不联网、不上传、无账号；
- **不打扰**：免打扰时段、3 秒提示条、稍后 10 分钟——开会、投屏、深夜都不至于让你把软件删了。

## 功能一览

| 模块 | 能力 |
|---|---|
| 复习闭环 | 定时到点 → 3 秒提示条 → 全屏弹窗；空格显答案，`1/2/3` 自评后自动下一题 |
| 调度算法 | 到期题按可提取性 R 升序、新题配额 ≤ 2、单题当日最多 2 次、答错 6 小时后可再测 |
| 免打扰 | 任意区间（支持跨午夜），区间内不弹、**不改任何到期时间**；手动「立即复习」不受限 |
| 稍后 10 分钟 | 弹窗内按 `S` 或点「稍后(S)」，当日 3 次后置灰；与「跳过」分开计数 |
| 积压消化 | 待复习 > 3×每批题量时，本批自动扩容至最多 2 倍（不推送轰炸） |
| 数据 | 题库 / 复习日志 / 设置三张表；WAL 模式；备份与恢复走 SQLite 官方 API |
| 标签与搜索 | 标签（逗号输入、列表前 3 折叠 +N、单选筛选）；LIKE 搜索题干 / 答案 / 解析 / 标签名，多词 AND |
| 导入 | `.md` / `.txt` 单文件或整个文件夹；frontmatter（标签/难度）；多题块切分；` ```quiz ` 围栏块；图片资产；导入预览与勾选；按题干纯文本去重 |
| AI 出题 | 选一篇笔记 → 调你自己的 OpenAI 兼容接口（DeepSeek / 通义 / Kimi / **本地 Ollama**）出题 → **走导入预览勾选后才入库**，标签取自笔记 |
| 弹窗答疑 | 答案态点「不懂，问一下」→ 就这道题问一句，模型答完显示在答案下方。**单问单答**，只发题干+答案+解析+这一问，不带历史 |
| 图片 | 编辑器里**粘贴或拖入**图片 → 存进 `userData/assets/<sha1>.<ext>`，题干留下 `![](asset://…)`；详情页与复习弹窗直接显示。只读本机文件，**从不联网** |
| 顽固题（Leech） | 最近 6 次自评里 4 次「不会」（且最近一次仍是「不会」）的题自动移出常规复习批次（列表标「顽固」），详情页可「重新学习」当新题重来；**全题库都是顽固题时自动放宽**，不允许弹窗说「没有题目」 |

### 主窗口快捷键

| 按键 | 动作 |
|---|---|
| `Ctrl/Cmd+F` | 聚焦搜索框 |
| `Ctrl/Cmd+N` | 新建题目（编辑态不覆盖，需先保存或取消） |
| `Esc` | 清空搜索（焦点在搜索框内时） |

### 弹窗快捷键

| 按键 | 动作 |
|---|---|
| `空格` / `回车` | 显示答案 |
| `1` / `2` / `3` | 不会 / 模糊 / 答对 |
| `Esc` | 跳过（记录为「不想学」，`rating = 0`） |
| `S` | 稍后 10 分钟（记录为「不方便」，`rating = −1`） |

<p align="center">
  <img src="docs/screenshot-quiz-question.png" alt="复习弹窗：题面" width="49%" />
  <img src="docs/screenshot-quiz-answer.png" alt="复习弹窗：空格显示答案后自评" width="49%" />
</p>

## 快速开始

### 从源码运行

```bash
npm install
node scripts/fetch-prebuild.mjs   # better-sqlite3 的 Electron 预编译包
node scripts/install-electron.mjs # 若 node_modules/electron/dist 不存在
npm run dev
```

要求：Node.js 22+、Windows 10/11（当前只在 Windows 上验证过）。

> `.npmrc` 已指向国内 npm 镜像（作者在无法直连 GitHub 的网络环境开发）；海外网络可删除该文件。

### 安装包

从 [Releases](https://github.com/Algene-514/ti-xing/releases/latest) 下载 `tixing-setup-1.7.0.exe` 双击安装（建议安装在英文路径）。自行构建见下方「打包」。

> **绿色版便携模式**：把 `win-unpacked` 复制到英文路径后，在 `tixing.exe` 同目录放一个 `portable.txt`，数据就落在旁边的 `userdata\`（不写 `%APPDATA%`，卸载 = 删目录）。

## 使用方式

### 录题

主窗口右下「+ 新建题目」，填题干 / 答案 / 解析即可。题目只存在本地数据库里。

### 从 Markdown / Obsidian 导入

支持 `.md` / `.markdown` / `.txt`，可选单个文件或整个文件夹（递归扫描，跳过 `.obsidian` 等隐藏目录）。选完先弹**预览**：能看到每道题的标题、标签、难度、图片张数；重复题灰显不可勾；确认后才入库。

```markdown
---
tags: [高数, 极限]
difficulty: 3
---
# 题目
求 $\lim_{x\to 0}\frac{\sin x}{x}$ 的值
# 答案
1
# 解析
洛必达，或等价无穷小。
```

- 段落关键字：`题目` / `题干` / `问题`，`答案` / `解答`，`解析` / `解析与思路` / `思路`（行首 1–3 个 `#`，关键字独占一行）；
- 一个文件可含多个「题目」块；找不到「题目」行时整篇当题目（不打断批量导入）；
- 也认 ` ```quiz ` 围栏块，内部按 `---` 切成 题干 / 答案 / 解析；
- frontmatter：`tags`（数组或逗号分隔都行）写进标签表；`difficulty` 决定新题初始 D（缺省 5，夹到 1–10）；
- 图片（`![[图.png]]` 或 `![](图.png)`）复制进 `userData/assets/<sha1>.<ext>`，引用改写成 `asset://`；单图超 10MB 跳过该图、题目照常导入；
- 整次导入一个事务，中途出错全部回滚；
- **去重按「题干纯文本」**：`**求** 1+1` 和 `求 1+1` 是同一道题，跳过。

### 界面与托盘

- 顶部四个控件：锁屏复习开关、触发间隔（**10–240 分钟自定义**）、每次题量（3/5/10）、目标保持率（**60–99% 自定义**）；
- 右上角 `⏰` 打开免打扰设置；
- 关闭主窗口 = 收进托盘；托盘菜单：立即复习 / 备份数据 / 从备份恢复 / 开机启动 / 定时弹窗（三态）/ 退出。

## 工作原理

```
定时轮询(30s) ──→ 到点？
                   ├─ 免打扰中 → 顺延到区间结束（不动任何题目数据）
                   └─ 否 → 取一批到期题 → 3 秒提示条
                              ├─ Esc / 点击 → 10 分钟后再说（不写日志）
                              └─ 3 秒到 → 全屏弹窗
                                        ├─ 空格 → 显示答案 → 1/2/3 自评 → 写库 → 下一题
                                        ├─ Esc → 跳过，90 分钟后再弹
                                        └─ S → 稍后，10 分钟后再弹
```

### 为什么是「间隔重复」

记忆强度 S 随时间衰减为可提取概率 R，到期点 R 恒等于目标保持率 p（默认 0.85）。答对会拉长 S、降低难度 D；答错则缩短 S、拉高 D。核心公式：

```
R(Δt) = 1 / (1 + Δt / (9S))
T_next = 9S(1/p − 1)                                  ← p = 目标保持率
答对：S' = S × (1 + e^(0.2×(5−D)) × (e^(4×(1−R)) − 1) × 1.5)
```

几个刻意的工程决策：

- **答对增长系数 K = 4**（设计原稿 0.1）：原稿下间隔每次只涨约 1.5%，永远到不了「3/7/16/35 天」的目标序列；
- **间隔上限 180 天**：乘性增长会让连对 6 次后的间隔飞到 ~580 天 = 一个学期都见不到这道题；
- **单题当日 ≤ 2 次**：否则「答错 → 6 小时后再见 → 又答错」的题会垄断每一次弹窗；
- **免打扰期间不动任何 `next_due`**：只推迟「弹窗时刻」，绝不篡改复习计划本身。

### 顽固题（Leech）

有些题不是「没复习」，是**现在学不会**：S 已经触底 0.10、每次到期都来抢名额、每次都答「不会」。实测 3 道题吃掉了 31% 的复习名额、贡献 71% 的「不会」——继续按普通题调度，等于每次复习有三分之一的时间在陪它们演戏。

规则：

- **判定**：最近 6 次自评里 **≥4 次「不会」**，且**最近一次仍是「不会」**。跳过（Esc）和稍后（S）不算，那是时机信号不是学习反馈。
  - 最初写的是「连续 4 次全不会」，拿真实数据一验，**一道都触发不了**——你的轨迹是 `1,1,2,1,3,1`，中间夹一个「模糊」就把连续打断了。改成窗口口径后，`penalty`(4/6) 与 `revenue`(4/6) 生效，`residual`(2/6) 不误伤。
- **处置**：不进常规复习批次，列表和详情页标「顽固」。
- **重来**：详情页「重新学习」→ S/D 回初始值、立刻可复习、判定从这一刻重新数（复习记录保留，不清历史）。
- **兜底**：如果手上的题全是顽固题，仍然照常弹——宁可按低效复习，也不能让弹窗说「没有题目」。

## 技术栈与架构

| 层 | 技术 | 职责 |
|---|---|---|
| 外壳 | Electron 33 | 窗口 / 托盘 / 全局快捷键 / 系统事件 |
| 主进程 | Node.js + better-sqlite3 | 计时调度、数据库、导入、备份恢复 |
| 界面 | React 18 + TypeScript 5.7 | 主窗口与全屏弹窗（无 UI 框架，纯 CSS） |
| 构建 | electron-vite 2 + Vite 5 | 三端打包，开发热更新 |
| 发布 | electron-builder 25 | NSIS 安装包 + 绿色版 |
| 测试 | node:test 风格断言 + CDP 冒烟 | 纯函数、真实 SQLite、界面行为三层验证 |

```
主进程（Node：调度 / 托盘 / 数据库 / 备份）
   │  ipcMain.handle  ◄──┐
   ▼                      │
preload：contextBridge 把白名单 API 挂成 window.tixing
   │                      │
   ▼                      │
渲染进程（React：主窗口 + 全屏弹窗）──► IPC 调用 ──┘

主进程独占一个 SQLite 文件（WAL）：题库 / 复习日志 / 设置
```

- 渲染进程零 Node 权限（`contextIsolation: true`），只能通过白名单 IPC 访问数据；
- 不加载任何远程内容，CSP + 本地文件；
- 单实例用 localhost TCP 端口探测（这台机器上 `requestSingleInstanceLock()` 不可用，见开发文档）。

## 项目结构

```
src/
├─ main/      index.ts 窗口/托盘/计时/提示条/DND/稍后/备份 IPC
│            db.ts      SQLite 建库迁移、CRUD、评分、日志、导入、顽固题判定
│            scheduler.ts  A 池到期题 + B 池新题 → 一批（顽固题默认不进）
├─ preload/   contextBridge → window.tixing
├─ renderer/  MainApp.tsx（主窗口）QuizApp.tsx（全屏弹窗）RichText.tsx MarkdownText.tsx styles.css
└─ shared/    srs.ts / dnd.ts / derive.ts / md.ts / mdInline.ts / leech.ts / rich.ts（纯函数，可独立测试）
test/         srs（16）+ dnd（9）+ rich（17）+ llm（25）+ core（38，真实 SQLite）
scripts/      冒烟（141 条行为断言）、预编译包、图标、打包核验
```

## 测试

```bash
npm run test:parse  # 28 条：Markdown 解析（frontmatter/分块/quiz 块）+ 纯文本口径 + 去重指纹
npm run test:assets # 9 条：图片改写、10MB 上限、改写前后指纹一致
npm run test:rich   # 17 条：图片 token 切分 + 行内 Markdown（只认 **加粗**/`代码`，2*3 不误伤）
npm run test:llm    # 25 条：模型输出清洗 + 请求层（mock：超时/401/5xx 重试）+ 答疑 prompt 与回答清洗
npm run test:srs    # 16 条：公式、常量、8 连对序列、间隔截断
npm run test:dnd    # 9 条：免打扰（重点跨午夜）
npm run test:core   # 38 条：真实 SQLite（调度/评分/日志/导入去重/标签/迁移 2→3→4→5/顽固题/设置范围）
npm test            # 以上全部（142 条）
npm run bench:import  # 200 文件导入预算（草案要求 3 秒内出预览）

node scripts/smoke-v11.mjs  # 25 条界面行为断言（需开发版窗口 + CDP）
node scripts/smoke-v12.mjs  # 17 条：标签/搜索/快捷键/新建入口
node scripts/smoke-v13.mjs  # 30 条：导入闭环（预览→提交→资产落盘→重复全跳过）
node scripts/smoke-v14.mjs  # 25 条：AI 出题闭环（本地 mock 模型服务，不出网；含 Key 加密落库校验）
node scripts/smoke-v15.mjs  # 21 条：图片闭环（四种格式显示 / 协议读图 naturalWidth / 粘贴插图 / 白名单）；带 exe 参数可测打包版
node scripts/smoke-v16.mjs  # 23 条：弹窗答疑（入口显隐 / 问答 / 输入框里按 1 不跳题 / Markdown 渲染 / 500 不写库）
node scripts/verify-v13.mjs # 12 条：对打包产物核验（自动找最新 dist-v*，自己起绿色版）
```

合计 **142 条**单元/集成断言 + **141 条**界面冒烟断言（smoke-v11 25 + v12 17 + v13 30 + v14 25 + v15 21 + v16 23）。其中 `test:core` 通过 esbuild 打包后用 Electron 的 Node 运行（better-sqlite3 编译的是 Electron ABI）。

## 用 AI 出题

主窗口左下「AI 设置」填三样：接口地址、模型名、API Key。接口要兼容 OpenAI（`POST {base_url}/chat/completions`）：

| 服务 | base_url | 模型示例 |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
| 本地 Ollama | `http://127.0.0.1:11434/v1` | `qwen2.5` |

然后「AI 出题…」选一篇 `.md` → 等 30–60 秒 → 在弹出的预览里勾选 → 入库。

- **Key 用系统加密（Windows DPAPI）存**，界面上只显示掩码；备份出去的 `.db` 解不开它
- 模型出的题**不会自动入库**，必须你逐条勾选——这是唯一的质量闸门
- 标签优先取笔记 frontmatter 的 `tags`，没有就用文件名；难度统一 5（笔记难度推不出来，不猜）
- 笔记超过 8000 字只取前 8000 字，预览顶部会提示
- 用 Ollama 的话全程离线，不发出任何网络请求

## 打包

```bash
npm run build
node node_modules/electron-builder/cli.js --win nsis --x64 --config.electronDist=node_modules/electron/dist
```

在无法直连 GitHub 的机器上需要这些环境变量（详见[开发文档](DEVELOPMENT.md)）：

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:ELECTRON_BUILDER_CACHE = '<项目>/tmp/eb-cache'
$env:TMP = '<项目>/tmp/nsis-tmp'; $env:TEMP = $env:TMP
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
```

产物：`dist-v160/tixing-setup-1.6.0.exe`（NSIS）与 `dist-v160/win-unpacked/`（绿色版，复制到英文路径可直接运行；放 `portable.txt` 即便携模式）。

## 已知限制

- **仅 Windows 验证过**；Linux/macOS 未测试。
- 图片能显示了（v1.5.0），但**公式（KaTeX）与 Markdown 排版（粗体 / 列表 / 表格）仍是纯文本**——那是 v1.3.1。
- 外链图片（`![](https://…)`）**故意不加载**，按纯文本原样显示（"不联网"这条线由 CSP 兜底）。
- 图片只增不删：删题不会删 `userData/assets` 里的文件（同一张图被多题引用，按 sha1 共享）。
- **弹窗答疑不落库**：问过的问答只在当前这一屏，切题就清空；也不带历史上下文（每次只发题干+答案+解析+这一问）。
- 绿色版默认用 `%APPDATA%\ti-xing`；同目录放一个 `portable.txt` 就变成便携模式（数据落在 `userdata\`，跟着目录走）。
- AI 出题**只做草稿**：模型出的题必须过预览勾选才入库；同一篇笔记重跑可能出近似但不相同的题（纯文本去重抓不到换说法）。
- 应用 exe 暂用 Electron 默认图标（无代码签名证书，`signAndEditExecutable: false`）。
- 界面暂无多语言。

## 路线图

| 版本 | 状态 | 内容 |
|---|---|---|
| v1.0 MVP | ✅ | 调度 / 主窗口 / 全屏弹窗 / 托盘 / 导入 / 备份恢复 / 打包 |
| v1.1.0 | ✅ | 3 秒提示条、免打扰时段 |
| v1.1.1 | ✅ | 稍后 10 分钟、积压单批扩容、间隔上限 180 天 |
| v1.2 | ✅ | 标签（最小版）、标签筛选、LIKE 搜索增强、窗口内快捷键、独立新建入口 |
| **v1.2.1** | ✅ | 间隔与保持率自定义（10–240 分钟 / 60–99%，失焦或回车提交，越界回退） |
| **v1.3.0** | 🧪 待验收 | 录题包·导入：Obsidian frontmatter、` ```quiz ` 围栏块、图片资产（asset://）、导入预览与勾选、按纯文本去重、迁移 2→3 |
| **v1.4.0** | 🧪 待验收 | AI 草稿出题：自带 API Key（`safeStorage` 加密存）、OpenAI 兼容接口、复用导入预览勾选、迁移 3→4（`source` 列） |
| **v1.5.0** | 🧪 待验收 | 图片闭环：`asset://` 协议（标准+安全 scheme）、详情页与复习弹窗显示、编辑器粘贴/拖入插图、`userData/assets` 按 sha1 去重 |
| **v1.6.0** | 🧪 待验收 | 弹窗答疑：答案态「不懂，问一下」，复用 AI 请求链路，**单问单答不带历史**；修复「输入框里打 1 会评分跳题」；绿色版支持 `portable.txt` 便携模式 |
| **v1.6.1** | 🧪 待验收 | 答疑 prompt 迭代：**先读题再答疑**，要求通俗（类比/举例/术语随手解释）+ 专业（条件边界说清、不确定就说），采样温度 0.55 |
| **v1.6.2** | 🧪 待验收 | 答疑瘦身：读题改为「心里做、不输出」，只留答案正文（去小标题、去开场白），2–4 句 / 150 字 |
| **v1.6.3** | 🧪 待验收 | 答疑回答支持行内 Markdown：`**加粗**`、`` `代码` ``（不认单星号斜体，避免误伤 `2*3`） |
| v1.7.0 | ✅ 已发布 | 顽固题（Leech）：移出常规批次 + 详情页「重新学习」+ 全顽固时放宽；迁移 4→5（`leech_reset_at`） |
| **v1.7.1** | ✅ 当前版本 | 顽固判定用真实数据校准：改为「最近 6 次里 4 次不会且最近一次也不会」，中间夹「模糊」不再打断 |
| v1.3.1 | 🧭 顺延 | KaTeX 公式 + 基础 Markdown 渲染 |

**明确不做**（防止功能膨胀，写下来就不加了）：统计图表 / 遗忘曲线、云同步与多设备、富文本编辑器、主题皮肤、连续天数与成就系统——这是刷题 App 的性格，不是题醒的。

**已破例**（附依据，别再当红线引用）：~~AI 出题~~ → v1.4.0，只做草稿生成 + 预览勾选，依据见 [DEVELOPMENT.md](DEVELOPMENT.md) §v1.4.0。

## 开发文档

环境坑（中文路径、单实例、userData）、设计稿偏离记录、每个版本的裁决理由、验收清单，都在 [DEVELOPMENT.md](DEVELOPMENT.md)。

## License

[MIT](LICENSE)
