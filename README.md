# skill 创造台

DSH 插件 `dsh-skill-studio`：**一个工位，两块面板** —— 左创造者写 skill 并拟达标标准，右试验田是真 DSH 会话，审计员逐条判，最后发布进本机技能库并同步 GitHub。

- 功能与交互设计：`docs/2026-12-25-skill-studio-design.md`
- 视觉设计（iOS 暖光玻璃 × 圈点）：`docs/2026-12-25-ui-visual-design.md`
- 动效样片（20s）：`docs/assets/ui-motion-demo.mp4`
- 内核实现任务书：`docs/superpowers/plans/2026-12-25-skill-studio-kernel.md`

## 目录

```
package.json              包声明（dsh.bundle.patch、入口 ./lib/index.js）
cordis.patch.yml          插件注入条目 id: skill-studio / name: dsh-skill-studio
lib/
  paths.js                DSH_HOME / SKILL_STUDIO_HOME / 技能库根 解析
  project-store.js        项目记录 studio.json + 设置 settings.json 读写
  skill-files.js          技能目录文件树/读写/复制/快照/hash/diff、安全相对路径、SKILL.md frontmatter
  versions.js             版本快照 v1,v2…（只快照技能目录，标准不进快照）
  standard.js             标准和 revision（standard.json ←→ project.standard）
  rounds.js               轮次 open / accept / void
  scoring.js              成绩对齐、scoreView、publishGate
  transcript.js           session 事件 → 可读转录文本
  audit.js                审计员提示词构建 + 输出解析（pass/fail/unknown）
  inventory.js            本机技能库清单（含 host 传入的非用户条目）
  github.js               已发布 skill 同步到 GitHub 专用仓库（git add/commit/push）
  http.js                 /api/skill-studio/* 路由表（makeRoutes(host)）
  host.js                 DSH 宿主适配（createHost(ctx)）
  ui.js                   界面静态页路由（/skill-studio、app.css、app.js）
  client.js               DSH 客户端入口：侧边栏「skill 创造台」+ 主区 iframe
  index.js                插件入口 apply(ctx)（注册 API 路由 + 界面路由）
web/
  index.html / app.css / app.js   界面单页（HTML/CSS/JS，无构建步骤）
motion/                  动效样片源工程（HyperFrames，见 docs/assets/ui-motion-demo.mp4）
scripts/
  studio.mjs              命令行入口（POST 到 /api/skill-studio/<method>）
  check.mjs               node --check + 动态 import 自检
tests/                    node:test 单测（全部用临时目录 + fake host，不依赖真实 DSH）
```

## UI

- **DSH 里**：左侧菜单「项目笔记」下面一项「skill 创造台」（order 65），点开占主区域。
- **独立访问**：`http://127.0.0.1:3080/skill-studio`（同一套 API）。
- 页面是 `web/index.html` + `app.css` + `app.js`，由 `lib/ui.js` 直接提供，无构建步骤；`lib/client.js` 只做侧边栏入口 + 主区 iframe。
- 已接上：顶栏流程条 / 版本档案 / 发布弹窗；创造者对话 + 标准条 + 报告卡（含对不齐时的「旧报告」提示）；试验田轮次 / 验收 / 重开 / 翻看旧轮；历史抽屉（项目 + 本机清单导入 / 删除草稿）；文件抽屉（树 / 编辑 / 新建 / 删除 / 保存）；设置（GitHub 仓库 + 三角色模型）；变种与发布模式（取代 / 共存）；原版被改动提示与还原。
- 动效：落笔 / 圈点 / 压印 / 翻纸 / 对流 / 拖缝吸附 / 验收加载环；`prefers-reduced-motion` 下静止。
- 配色：亮 / 暗双色，跟随系统 `prefers-color-scheme`。

## 自检与测试

```powershell
node --test          # 全部单测
node scripts/check.mjs   # 所有 lib/scripts 语法检查 + 动态 import
```

## 注入（队长做 Task 8 活体验收时）

插件已做成可直接注入的形态，不用改代码：

```
dev_inject_plugin  dir = D:\插件创造\skill创造台
```

注入后路由挂在 `http://127.0.0.1:3080/api/skill-studio/*`（插件入口 `apply(ctx)` 注册 `webServer` 路由，全部 exact 路径）。

先确认路由已生效：

```powershell
node scripts/studio.mjs state
```

或 curl：

```powershell
curl -s -X POST http://127.0.0.1:3080/api/skill-studio/state -H "content-type: application/json" -d "{}"
```

`STUDIO_BASE` 环境变量可覆盖地址（默认 `http://127.0.0.1:3080`）。

## HTTP 路由一览

统一响应：成功 `{ ok: true, value }`；失败 `{ ok: false, code, message }`（HTTP 状态码按错误码映射）。全部入口只收 `POST` + JSON。

| 路由 | 入参 | 说明 |
|---|---|---|
| `state` | `{}` | 项目摘要列表、当前项目、设置 |
| `project/create` | `{ displayName, description, skillName? }` | 新建草稿：在隔离草稿区 `$SKILL_STUDIO_HOME/projects/<id>/skill/` 建目录、建创造者会话并注入「创造者须知」；**不写本机技能库** |
| `project/import` | `{ skillName, displayName?, newName?, description? }` | 本机用户目录里的 skill：把已安装版本复制进项目隔离草稿区（快照 v1，by=import），原版留在技能库不动；内置/插件只读 skill：把正文复制成隔离草稿（默认名 `<skillName>-copy`，可用 `newName` 指定），原版不动 |
| `project/current` | `{ id }` | 记住当前项目 |
| `project/delete` | `{ id }` | 删除草稿项目（只允许非 published）。草稿只在项目自己的 `skill/` 隔离区，删除时移进 `$SKILL_STUDIO_HOME/_trash/<id>/<skillName>`，**本机技能库不动**；旧版遗留变种（原版在存放区）删除时把原版放回技能库 |
| `project/get` | `{ id }` | `{ project, report, lastReport, score, gate, standard }`；`lastReport` 是最近一份已验收报告（即使和当前版本/标准对不齐，界面仍以「旧报告」显示） |
| `project/sync` | `{ id }` | 拉 standard.json 回来 + 变化则记新版本（by=creator） |
| `project/variant` | `{ id, newName?, displayName? }` | 体检后做变种：原版留在技能库不动；项目改名为新名字，草稿仍在隔离区继续做；`origin.variant=true`；发布时再选 replace/coexist |
| `project/original-status` | `{ id }` | 体检中原版是否被改动：`{ applicable, changed, originalName }`（当前文件 hash 与 v1 快照不一致即 changed） |
| `project/restore-original` | `{ id }` | 用体检前的底（by=import 的那一版）还原原版目录 |
| `round/from-version` | `{ id, version }` | 「拿这版重开试验」：作废当前 open 轮 → 把 vN 快照写回技能目录（记成新版本）→ 开新轮 |
| `creator/message` | `{ id, text }` | 发消息给创造者，等回复；前后做 sync；第一次出现 v1 自动开第 1 轮 |
| `creator/notify` | `{ id, text }` | 同 message（语义上是系统通知），不自动开轮 |
| `creator/transcript` | `{ id }` | 创造者会话的结构化记录：`{ blocks, live }`（user / assistant / tool，注入上下文隐藏） |
| `creator/steer` | `{ id, text }` | 中途插话（DSH 会话 steer）：把消息插进正在跑的回合，立即返回，不等待回复 |
| `creator/stop` | `{ id }` | 停止创造者当前回合（sessionController.cancel） |
| `round/start` | `{ id }` | 有 open 轮次则返回它，否则开新轮（需要 currentVersion≥1） |
| `round/prompt` | `{ id, text }` | 把用户消息发进当前 open 轮的试验会话（不等待 idle）；会话里还没有「加载者须知」时先注入/前缀一份冻结版 skill 正文 |
| `round/transcript` | `{ id, round? }` | 当前轮（或指定轮）的转录：live 读取优先，否则读快照 |
| `round/blocks` | `{ id, round? }` | 当前轮（或指定轮）的结构化记录：`{ round, live, blocks, text }`（界面用 blocks；没有 live 记录时回退 text） |
| `round/accept` | `{ id }` | 验收当前 open 轮：存转录快照 → 审计员 LLM → 存报告 → acceptRound → 报告摘要通知创造者并等回复 |
| `round/reopen` | `{ id }` | 作废当前 open 轮，同版本开新一轮 |
| `round/stop` | `{ id }` | 停止试验田当前回合（sessionController.cancel） |
| `round/next` | `{ id }` | sync 后若无 open 轮则按最新版本开新轮 |
| `file/tree` | `{ id }` | 技能目录文件列表 `[{path,size}]` |
| `file/read` | `{ id, path }` | 读文本（≤512KB），拒绝越界路径 |
| `file/save` | `{ id, path, content }` | 写文件 → 记新版本（by=manual, 手动修改）→ 通知创造者并等回复，返回 diff |
| `file/delete` | `{ id, path }` | 删文件 → 记新版本 → 通知创造者 |
| `file/write` | `{ id, path, content }` | 写文件但不记版本、不通知（下一次 sync 记版本） |
| `inventory/list` | `{}` | 本机技能清单（用户目录可写 + host `ctx.skills.list()` 补的非用户只读条目） |
| `publish/preview` | `{ id, skillName?, description?, mode? }` | 返回 `{ gate, nameConflict, fields, version, status, publishedVersion, variant }`；变种时 `variant = { originalName, modes: ['replace','coexist'] }`，`mode=replace` 时 fields.skillName 是原版名 |
| `publish` | `{ id, skillName?, description?, mode? }` | **唯一写本机技能库的入口**：改隔离草稿 SKILL.md frontmatter 的 name/description → 复制进 `$DSH_HOME/skills/<skillName>/`（覆盖本项目自己的已安装副本；别人的目录报 `name-taken`）→ 标 published → 同步 GitHub（未配置返回 unconfigured）。改名发布时移除旧的自有副本。变种必须传 `mode`：`replace` = 变种用原版名字安装、原版备份进 `archive/<id>/`；`coexist` = 原版保留在技能库、变种用新名字安装 |
| `settings/get` | `{}` | 设置（github、roles、currentId） |
| `settings/set` | `{ github?, roles? }` | 改设置 |
| `models/list` | `{}` | 宿主 `llm` 的 provider / model 目录，给设置弹窗做下拉选择 |

## 完整闭环（CLI 示例）

```powershell
# 1. 造一个新 skill（草稿在项目隔离区，发布后才进本机技能库）
node scripts/studio.mjs project/create '{"displayName":"打个招呼","skillName":"studio-demo-hello","description":"演示"}'
# → value.project.id = st-xxxx

# 2. 让创造者写 SKILL.md + standard.json
node scripts/studio.mjs creator/message '{"id":"st-xxxx","text":"做一个 skill：当用户说「打个招呼」时，用固定格式回复：先一句话问候 + 列出三条今天宜做的事。再为它写 3 条可判定的达标标准。"}'
# → value.project.currentVersion = 1；value.round = 第 1 轮（自动创建，open）

# 3. 在试验田里发一句用户消息，等它跑完（也可以直接看 project/get）
node scripts/studio.mjs round/prompt '{"id":"st-xxxx","text":"打个招呼"}'

# 4. 看转录
node scripts/studio.mjs round/transcript '{"id":"st-xxxx"}'

# 5. 验收（审计员 → 报告 → 创造者主动回复）
node scripts/studio.mjs round/accept '{"id":"st-xxxx"}'

# 6. 手动改一处文件 → 自动记 v2 并通知创造者
node scripts/studio.mjs file/save '{"id":"st-xxxx","path":"SKILL.md","content":"..."}'

# 7. 下一轮（新版生效）
node scripts/studio.mjs round/next '{"id":"st-xxxx"}'

# 8. 发布（先 preview 看门槛和重名）
node scripts/studio.mjs publish/preview '{"id":"st-xxxx"}'
node scripts/studio.mjs publish '{"id":"st-xxxx","description":"一句话描述"}'
```

## 数据落盘位置

- 工位数据：`$SKILL_STUDIO_HOME`（缺省 `$DSH_HOME/skill-studio`）
  - `projects/<id>/studio.json`：项目、版本列表、标准（含历史）、轮次
  - `projects/<id>/skill/`：**隔离草稿目录**（创造者与文件编辑器只写这里）
  - `projects/<id>/standard.json`：创造者写的标准（`{ items: [{id,text}] }`）
  - `projects/<id>/versions/v<n>/`：版本快照（只含技能目录文件）
  - `projects/<id>/reports/r<n>.json`：验收报告
  - `projects/<id>/rounds/r<n>.transcript.txt`：转录快照
  - `settings.json`：currentId、github.repoDir、roles
- 草稿 skill 目录：`$SKILL_STUDIO_HOME/projects/<id>/skill/`（隔离区；**草稿绝不出现在本机技能库**）
- 已发布 skill 目录：`$DSH_HOME/skills/<skillName>/`（只有 `publish` 才会写；所有会话可见）
- 旧版存放区：`$SKILL_STUDIO_HOME/archive/<id>/`（路径函数已备，变种挪出流程留给后续任务）

## 实测修正（对齐真实 DSH API）

以下均查自 `D:\dsh\node_modules\.pnpm\` 下对应包的类型定义/实现，与本任务书假设不同处已在代码里对齐：

1. **`sessionController.create`**：签名是 `create(request: SessionCreateRequest): Promise<SessionCreateValue>`，`SessionCreateRequest` 是 `{ cwd?, workspaceId?, sessionId?, agentPreset? }`，返回 `{ sessionId, agentPreset? }`（**不是**直接返回字符串）。`lib/host.js` 里兼容取 `created.sessionId`。
2. **`sessionController.prompt`**：两个参数 `prompt(request: SessionPromptRequest, signal: AbortSignal)`；`request` 必须带 `requestId`（本实现用 `studio-<uuid>`）、`sessionId`、`mode: 'queue' | 'steer'`、`content: PromptContentPart[]`（`{type:'text',text}`）。`host.prompt` 里用 `AbortSignal.timeout(10min)`。
3. **空闲等待**：`ctx.agents.get(sessionId)` 返回的 `Agent` 有 `whenIdle(): Promise<void>`（`dsh-agent` 的 `runtime-types.d.ts`）。`whenIdle()` 在当前活动（含后续唤醒）收敛到静止后 resolve，无需轮询。
4. **创造者须知注入**：`agent.inject(message: UserMessage)` 存在，但消息必须是一个完整的 `UserMessage`（至少 `id`、`role:'user'`、`content`、`source:{kind}`）。`inject` 走 `next-step` 且**不唤醒**驱动（`send(input,'next-step',false)`），所以空闲的创造者会话会等到第一次 `prompt` 时才把它与消息一起消费——这点正好符合「须知随首条消息生效」。如果用 `@deepseek-ai/dsh-llm` 的 `createUserMessage` 也可以，但为避免测试环境无该包依赖，`host.js` 里用等价的纯对象构造（`id` 用 `randomUUID()`）。
5. **读取会话事件**：`ctx.sessions.get(sessionId).snapshotEvents()` 只对 live 会话可用；冷会话走 `sessionController.inspect(sessionId)`（返回 `{ events, ... }`）。`host.readEvents` 先试 live，再试 `inspect`，都拿不到抛 `session-cold`。
6. **`ctx.llm.stream`**：签名 `stream(options: GenerateOptions): AsyncIterable<StreamChunk>`；`GenerateOptions` 需要 `provider`、`model`、`messages: RequestMessage[]`（可放 `{role:'user', content:[{type:'text',text}]}` 这种无 id 的 `RequestUserInput`）、`system?`、`maxTokens?`、`signal?`。输出 chunk 看 `type === 'text-delta'` 累加 `chunk.text`；`type === 'finish'` 时 `reason.kind` 为 `error`/`aborted` 视为失败（抛 `llm-failed`）。没有 `maxTokens` 上限报错，默认 4000。
7. **默认模型**：`ctx.get('agentDefaultModel').currentSelection()` 返回 `ModelSelection`（`{provider, model, reasoningEffort?}`），不是字符串。
8. **`ctx.skills.list({})`** 返回 `SkillSummary[]`（`{ name, description, path?, source, provider, invocation }`），`source` 取值如 `'user-dsh' | 'bundled' | 'project-dsh'`；`inventory.js` 把用户目录外的条目按 `writable:false` 追加。
9. **`webServer.register(route)`**：返回 disposer `() => void`；路由形状 `{ kind: 'exact' | 'prefix', path, handler(req, res) }`，重复 `(kind, path)` 会 throw——所以 `index.js` 在 `scope.effect` 里注册并统一回收 disposer（照抄 `dsh-project-notes/lib/index.js` 的 `ctx.inject(['webServer'], scope => scope.effect(...))` 写法）。
10. **`ctx.sessions.get` / `ctx.agents.get` 服务名**：会话存储是 `ctx.sessions`（`SessionStore`），Agent 注册表是 `ctx.agents`（`AgentRegistry`，`get(id)` 返回裸 `Agent`），都由各自包的类型声明确认。

### 其它实现选择（非 API 差异，记录备查）

- 版本 v1 的定义：草稿创建时技能目录是空的（没有 SKILL.md），`syncProject` 不会把空目录记成 v1；等创造者写出 SKILL.md 后的第一次 sync 才记 v1 并自动开第 1 轮。
- `round/accept` 时若试验会话没有任何可读事件，不报 `no-transcript`，而是用一句「（本轮没有任何可读记录…）」占位，让审计员把每条判为 `unknown`（与设计稿「这轮根本没触发这个 skill 也照实写」一致）。
- 审计员输出若未提「偷看了标准」而转录里出现 `standard.json` 的读取痕迹，内核会在 `notes` 里补一条。解析器要求输出 id 必须属于当前标准、result 三态、否则抛 `bad-audit-output`；缺失项自动补 `unknown`（evidence：`审计输出缺少该条`）。
- `上一轮 X/Y` 对比只有在上一份 accepted 报告的 `standardRevision` 未变时才带出（改标准后不显示对比）。
- `publish` 改技能名（skillName 变化）时先检查目录/项目重名，重名抛 `name-taken`；改名会把技能目录 rename 到新名字。
- `file/save` 的 diff 统计 `added/removed/changed` 以「上一个版本快照 → 新版本快照」比对（`~changed` 为内容变更文件数）。

## 2026-12-25 验收后修复记录

- **试验田加载的版本和本轮版本不一致**（第 1 轮记作 v1.0，试验会话却从实时技能库读到了最新稿 v4）：轮次开始时把该版本快照的 SKILL.md 全文冻结进「加载者须知 v1」注入试验会话，并明确禁用 `skill` 工具加载同名 skill（那个读的是创造者实时目录）。旧的 open 轮次下一次 prompt 时会补注入/前缀。成功注入会记在 round 上（`noticeInjected`），因为刚注入的消息在下一个 turn 开始前不会出现在 `snapshotEvents` 里，否则会重复注入。
- **「验收这一轮」失败 422 `empty auditor output`**：审计员模型跑 high 推理档时把 4000 maxTokens 全部耗在推理上，正文为空。`llmOnce` 现在 maxTokens 8192、收 `reasoning-delta` / `usage` / `finish` 诊断；首轮无正文且设置了 reasoningEffort 时自动去掉 effort 重试; 仍无正文抛 `llm-failed` 并带 finish / 推理字数 / 输出 tokens 诊断。


- **删草稿的死结**：`project/delete` 只删 `projects/<id>`，studio 新建的草稿目录仍留在技能库，导致同名重建报 `name-taken`。现改为：`origin.type === 'new'` 的草稿在删除时把技能目录 `rename` 进 `$SKILL_STUDIO_HOME/_trash/<id>/<skillName>`（可回收，不再污染技能库、同名可重建）。
- **三个角色的模型设置只对审计员生效**：`host.createSession(cwd, role?)` 新增 role 参数，创建会话后读 `settings.roles[role]` 并调 `sessionController.selectModel({ sessionId, provider, model, reasoningEffort? })`；`ensureCreatorSession` 传 `'creator'`，`startRoundFor` 传 `'tester'`。未配置时仍跟随全局默认模型。
- **只读 builtin 列得出却导不进**：`project/import` 在用户技能目录找不到时，回查 `host.listSkills()`，再用新增的 `host.readSkill(name)`（`ctx.skills.get(name, {})`）取正文；`setFrontmatterField` 重写 name/description 后写进新的可写目录（默认 `<skillName>-copy`，可用 `newName` 改名）。项目 `origin.type` 记 `new`、`originalName` 记来源名，删除时连同副本目录一起进 `_trash`。
- **转录里注入内容过长**：`eventsToTranscript` 把注入型 user/message（AGENTS.md、skill catalog、时间上下文等）裁剪到 200 字并标「截断」，真用户消息、assistant 消息、工具调用/结果不裁剪。
- **补上的功能**：`project/variant`（原版挪出到旧版存放区、变种新名字进技能库）、`publish` 变种 `mode: replace | coexist`、`round/from-version`（拿这版重开试验）、`project/original-status` + `project/restore-original`（体检中原版被动过的提示与还原）、变种草稿删除时还原原版。

## 本阶段未做（留给后续 / 队长）

- **UI**：无 client.js、无 slots、无面板。
- **Task 8 活体验收、Task 9 清理样例**：由队长在注入后执行（见上「注入」与「完整闭环」）。
- 「变种」（`project/variant`、原版挪出 `archive`、`publish` 的 `mode: replace | coexist` 语义）只预留了 `archiveDir` 路径函数与冲突检测；发布时的「取代原版 / 与原版共存」需后续任务补。
- 版本档案里的「拿这版重开试验」：已有 `versions.restoreVersionAsNew`，但没有对应的 HTTP 路由（任务书路由表未列）。
- 对照试验开关、外部导入（zip/文件夹）按设计稿首版不做。

## v2.0（创造者驱动的实验田 · 2026-12-26 起）

- 新流程：立项访谈 → 立项契约（contract.json）→ **用户点「开启新实验田」开实验田（trials/）** → 多轮发消息测（studio_tester_send/wait/read）→ 流程走完交卷打分（studio_score_submit）→ 人工检查点打分（过/不过 + 理由）→ 全部分数卡判完自动迭代（需要新实验田时停下请用户再开）。
- 新存储：projects/<id>/trials/<n>/trial.json（实验田 + cases）、scores/<id>.json（交卷：agentVerdicts + humanVerdicts + pendingHuman）、contract.json、testplan.json、loop.json、memory.json（全局在 `$SKILL_STUDIO_HOME/memory.json`）。
- 检查点：standard.json 的 item 可带 kind:"human"（人工检查点，用户判）；缺省为 agent 检查点（审计员判）。旧数据缺 kind 视为 agent。
- 创造者工具（DSH tools，经 ctx.tools.register）：studio_state / studio_trial_open（禁用，user-trial-only）/ studio_trial_refresh（禁用，user-trial-only）/ studio_trial_close（仅用户要求时）/ studio_tester_send / studio_tester_wait / studio_tester_read / studio_tester_stop / studio_score_submit / studio_scores / studio_loop / studio_memory_add / studio_memory_list。只对创造者会话生效。新实验田只能由用户点界面「开启新实验田」（trial/open；界面开田时同步 skill 文件记新版本并唤醒创造者继续测试）。
- HTTP 新路由（/api/skill-studio/...）：overview/get、trial/open|refresh|close|list|blocks|from-version、tester/send|stop、score/list|submit|human、loop/state|action、memory/list|add|update|delete、contract/get、testplan/get。
- 旧 round/*、reports/* 保留只读（界面不再显示旧轮次）。
- 看门狗（lib/index.js 5s tick）：loop 为 running 且创造者空闲时，host 发「[host·自动循环] 继续」叫醒它；用户对创造者说话/点停止会把 loop 置 paused。
- 记忆：用户说「记住……」→ 创造者写 memory（全局或项目）→ 新创造者会话的须知里直接注入记忆正文；设置弹窗新增「创造者记忆」管理（添加/删除）。
- 前端：试验田按钮「开启新实验田」；分数卡挂在对应 case 最后一条回复下；人工检查点有「过 / 不过」+ 理由输入框（不过必填）；顶栏显示最近一次交卷的通过数 + 自动循环状态。

### v2.1 草稿隔离（2026-12-26）

- 项目工作副本：`projects/<id>/skill/`（`paths.projectWorkDir`）。新版本快照 `versions/v<n>/`、文件读写、文件编辑、`restore-original`、`round/from-version` 全部只碰这个隔离目录。
- 本机技能库 `$DSH_HOME/skills/` 只在 `publish` 时被写：由 `isolation.installToLibrary` 先复制到 staging 再原子替换目标目录；`project.publishedName` 记录本项目的自有安装副本，`project/variant`（`origin.variant`）之前，同名覆盖仅允许自有副本，外来目录一律 `name-taken`。
- 创造者须知 v10：告知创造者隔离草稿区路径，且技能库只读、不要直接写；访谈按缺口问、答完同一回合交付「契约 + 达标标准 + 测试方案书 + SKILL.md 初稿」并写盘，不再另要一次确认；自动迭代授权在访谈里问掉；`studio_tester_send` 同 case 交卷前连发 = 多轮同一次尝试，交卷后再发 = 下一次尝试（单独出分）；**同一实验田所有分数卡的人工检查点打完前不许继续迭代**（host 会用 `human-pending` 拒绝 resume/refresh/开新田）；**新实验田只能由用户在界面点「开启新实验田」**——创造者的 `studio_trial_open` / `studio_trial_refresh` 一律被拒（`user-trial-only`）；需要新田时创造者把 skill 文件写好、停下请用户开；用户开田后 host 自动同步 skill 文件记新版本、置 loop running 并唤醒创造者按 testplan 继续。老会话下次发消息会自动重注入。
- 打分锚定：每次交卷记下 `attempt / fromSeq / toSeq / anchorSeq`（anchorSeq = 这次尝试最后一条 assistant 输出）；界面把所有分数卡（不是只显示每 case 最新一张）按 anchorSeq 插在对应输出后面，并标「第 N 次交卷」。重复交卷幂等。旧分数没有 anchor 时用 trial.cases 的 lastSeq 兜底定位。
- 人工检查点门禁：`scoreHuman` 只有在最新实验田**没有任何分数卡剩待判**时才把 loop 置 running 并叫醒创造者（叫醒消息汇总全部分数卡的结果与理由）；还有待判时 loop 保持 waiting_human、不叫醒。`openTrial` / `trial/from-version` / `loopAction('resume')` 在有待判时抛 `human-pending`；watchdog 发现 running 却有待判时把 loop 收回 waiting_human。界面在试验田提示与评分 toast 里显示还差几张分数卡待判。
- 用户显式跳过重测：界面点「开启新实验田」若被 `human-pending` 拦住，会弹确认「跳过未判分数卡，直接重测？」；确认后 `trial/open {force:true}`（`trial/refresh` 同理）开新实验田、旧实验田与待判分数卡保留、loop 置 running 并唤醒创造者按 testplan 继续测试。创造者没有开田工具权限（`user-trial-only`），跳过由用户在界面确认。
- 发布弹窗自动带入：名字用 project.skillName（变种 replace 用原版名、coexist 用变种名）；一句话描述由 `publish/preview` 从 `skill/SKILL.md` 的 frontmatter description 自动带入（空则回退 project.description）；`publish` 传空 description 也不会覆盖 SKILL.md 原有描述。用户直接点「确认发布」即可。
- 发布后继续改草稿不影响已安装版本；再点发布才覆盖。改名发布会移除旧的自有安装副本 + GitHub 侧删除旧名目录（`syncPublished action:'delete'`）。
- 旧数据迁移（`lib/isolation.js` `migrateDrafts`，首次请求/工具调用时一次性执行）：老的新建草稿从技能库**移出**到项目隔离区；导入的原版 / 已发布项目把技能库副本**复制**进隔离区并留在技能库；旧变种（原版在 archive）迁移后 `origin.variant=true`；技能库缺失但有版本快照时用最新快照播种隔离区。
- 删除草稿：只把隔离草稿移进 `_trash`，不碰技能库；变种/导入场景不再改动已安装原版。
