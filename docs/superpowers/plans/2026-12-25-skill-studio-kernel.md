# skill 创造台 · 内核实现计划（无 UI）

> **For agentic workers:** 本计划是「内核阶段」的实现任务书。逐条执行，每步跑测试验证。UI 不在本阶段范围内。

**Goal:** 在没有界面的前提下，把 skill 创造台的内核跑通：项目/版本/标准/轮次/验收/发布/GitHub 同步/手动改文件通知/本机清单，全部通过同一套 HTTP 接口操作，并用一个真实小样例从建到发布走完整条闭环。

**Architecture:** 两层。A 层纯 Node（无 DSH 依赖、可单测）：存储、版本快照、标准、轮次、报告、成绩对齐、审计提示词与解析、清单扫描、GitHub 同步。B 层宿主胶水（`lib/index.js`，跑在 DSH 进程里）：注册 `/api/skill-studio/*` HTTP 路由，创建创造者会话与试验会话、转发消息、读会话事件、调 LLM 当审计员。

**Tech Stack:** Node 24 ESM（`type: module`），`node:test`，`node:fs/promises`，`node:child_process`（git），DSH host 服务（`webServer`、`sessionController`、`agents`、`sessions`、`llm`、`skills`）。

**Spec:** `D:\插件创造\skill创造台\docs\2026-12-25-skill-studio-design.md`（功能设计稿，先读）

**项目根**：`D:\插件创造\skill创造台\`（插件包根，含 `package.json`、`lib/`、`tests/`、`scripts/`）

---

## Global Constraints

- 项目根就是插件包根：`package.json` `name` 用 `dsh-skill-studio`，`type: module`，`main: ./lib/index.js`，`exports` 含 `"."`、`"./package.json"`。
- 不写任何 UI（不建 `client.js`、不注册 slots）。
- 所有会改磁盘的纯函数，存储根必须可通过环境变量 `SKILL_STUDIO_HOME` 覆盖（测试用临时目录）；缺省为 `$DSH_HOME/skill-studio`（`DSH_HOME` 缺省 `~/.dsh`）。
- 本机技能库根：`$DSH_HOME/skills`（缺省 `~/.dsh/skills`）。
- 草稿 skill 直接放在本机技能库真实目录 `$DSH_HOME/skills/<skillName>/`（不隔离）。
- 达标标准**不写进 SKILL.md**，存 `$DSH_HOME/skill-studio/projects/<id>/standard.json`，不进技能目录。
- 所有 HTTP 路由前缀 `/api/skill-studio`，统一返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`；HTTP 方法 POST（`GET /state` 也可）。
- 不删用户数据、不覆盖已有 skill 目录除非发布流程明确要求（名字冲突必须报错）。
- 提交：本仓库用 git，每完成一个任务 commit 一次。

---

## 文件地图（File Structure）

```
D:\插件创造\skill创造台\
  package.json
  cordis.patch.yml            # - insert: - id: skill-studio / name: dsh-skill-studio
  lib\
    paths.js                  # 根路径解析
    project-store.js          # studio.json 读写、新建/列表/删除
    skill-files.js            # 技能目录文件读写、目录快照、目录 hash、diffStat、frontmatter 解析、名字校验
    versions.js               # 版本快照、恢复、按 hash 检测变化
    standard.js               # standard.json 读写 + revision 递增 + 快照
    rounds.js                 # 轮次 open/accept/void/next
    scoring.js                # 成绩对齐、发布门槛
    transcript.js             # 会话事件 → 可读记录文本
    audit.js                  # 审计提示词构建 + 解析
    inventory.js              # 本机 skill 清单
    github.js                 # 发布同步 git
    http.js                   # 路由表（依赖注入一个 host 适配器）
    host.js                   # DSH 适配：会话创建/发送/读取、LLM 一次性调用
    index.js                  # 插件入口 apply(ctx)
  scripts\
    studio.mjs                # 命令行操作入口（调 HTTP）
  tests\
    *.test.mjs                # 纯模块单测
```

---

## 接口（写给实现者）

### samples / 数据形状

`studio.json`（`projects/<id>/studio.json`）：
```json
{
  "id": "st-xxxx", "skillName": "my-skill", "displayName": "显示名",
  "description": "一句话", "status": "draft",
  "origin": { "type": "new", "sourcePath": null, "originalName": null, "writable": true, "movedOut": false },
  "creatorSessionId": null, "testSessionId": null,
  "currentVersion": 0, "publishedVersion": null,
  "versions": [],
  "standard": { "revision": 0, "items": [], "updatedAt": null, "history": [] },
  "rounds": [],
  "createdAt": "...", "updatedAt": "..."
}
```
- `versions[]` 项：`{ n, hash, changeNote, by: "creator"|"manual"|"import", createdAt }`
- `standard.items[]`：`{ id: "s1", text: "..." }`；`history[]`：`{ revision, items, at }`
- `rounds[]` 项：`{ n, version, sessionId, status: "open"|"accepted"|"void", startedAt, acceptedAt, reportId, voidedAt }`
- 报告：`projects/<id>/reports/r<roundN>.json`：`{ round, version, standardRevision, standardItems, verdicts: [{ id, result: "pass"|"fail"|"unknown", evidence }], passed, total, transcriptPath, createdAt }`
- 转录快照：`projects/<id>/rounds/r<roundN>.transcript.txt`
- 版本快照目录：`projects/<id>/versions/v<n>/`（复制技能目录全部文件）
- 旧版存放区：`skill-studio/archive/<id>/`（v0 可先建目录函数，变种挪出流程留到任务 10）

### 模块导出（A 层纯函数）

`lib/paths.js`
```js
export function studioHome(env = process.env)
export function skillsHome(env = process.env)
export function projectDir(id)
export function projectSkillDir(skillName)
export function archiveDir(id)
```

`lib/project-store.js`
```js
export async function listProjects()
export async function loadProject(id)           // null if missing
export async function saveProject(project)
export async function createProject({ skillName, displayName, description, originType, originalName, sourcePath })
export async function deleteProject(id)
```
- `createProject`：校验 skillName（kebab-case）、拒绝与已存在项目或技能库中已有目录重名；建 `projects/<id>/`、`projects/<id>/studio.json`；skill 目录由调用方（host）创建。

`lib/skill-files.js`
```js
export function validateSkillName(name)         // /^[a-z0-9]+(?:-[a-z0-9]+)*$/, throw Error(code='bad-skill-name')
export async function ensureSkillDir(skillName)
export async function readTree(dir)             // [{ path, size }] posix rel, 递归, 排序, 跳过 .git/node_modules
export async function readText(file, maxBytes = 512 * 1024)
export async function writeText(file, text)
export async function removeFile(file)
export async function snapshotDir(src, dst)     // rm -rf dst 再 copy（保留目录）
export async function copyDir(src, dst)
export async function hashDir(dir)              // sha256 over sorted relpath+file bytes
export async function diffStat(oldDir, newDir)  // { added, removed, changed } 按文件数
export function safeRelPath(rel)                // 拒绝绝对路径、.. 越界；返回正斜杠路径
```

`lib/versions.js`
```js
export async function recordVersion(project, { changeNote, by })  // 对比 hashDir(技能目录) 与最新版本 hash；相同→返回 null；否则快照、push、currentVersion=n、saveProject、返回 version
export async function latestVersion(project)
export async function restoreVersionAsNew(project, n, note)      // 拿版本 n 的文件写回技能目录并记成新版本
export async function versionSkillDir(project, n)
```

`lib/standard.js`
```js
export async function readStandard(project)     // { revision, items, updatedAt, history }
export async function writeStandardFromItems(project, items)  // 归一化 [{id,text}]，revision+1，追加 history，写 standard.json + studio.json
export async function syncStandardFile(project) // 读 projects/<id>/standard.json（创造者写），若 items 内容变化则 revision+1 并同步回 project.standard；返回 {changed, revision}
```
注意：创造者与内核共写同一个 `standard.json` 会打架——规定：**创造者只写 `projects/<id>/standard.json`**（`{ "items": [{"id":"s1","text":"..."}] }`），内核的 `history` 存在 `studio.json` 的 `project.standard`。`syncStandardFile` 是唯一把文件内容并回 project 的地方。

`lib/rounds.js`
```js
export function openRound(project, version)     // 返回新 round（n=最大+1, version, sessionId:null, status:'open'），但**不**写 sessionId——由 host 回填后 saveProject
export function findRound(project, n)
export function currentOpenRound(project)
export function acceptRound(project, n, reportId)
export function voidRound(project, n)
```

`lib/scoring.js`
```js
export function alignedReport(project, reportsById)  // 取「最近一份 accepted 报告」当且仅当 report.version===project.currentVersion && report.standardRevision===project.standard.revision，否则 null
export function scoreView(project, report)  // { aligned, passed, total, verdicts: { [itemId]: 'pass'|'fail'|'unknown'|null }, staleReason }
export function publishGate(project, report) // { ok, stale, message }  ok=report 且 passed===total；stale 时 message 说明「还没试过 / 最近一轮未全过」
```

`lib/transcript.js`
```js
export function eventsToTranscript(events)  // 把 session 事件数组转成文本：user/message(仅 source.kind==='user' 的当作用户)、assistant/message 的 text 块、tool/call(name+arguments)、tool/result(截断 2000 字)、turn/end；每条前缀 [seq] 类型
```

`lib/audit.js`
```js
export function buildAuditorPrompt({ standardItems, transcript, skillName })  // 要求模型只输出 JSON：{verdicts:[{id,result:'pass'|'fail'|'unknown',evidence}]}，并说明每条规则：通过/不通过/判不了（证据不足）、必须引用原文证据、若记录里出现读取标准文件的行为要在 notes 里写明「偷看了标准」
export function parseAuditorOutput(text)  // 去掉 ```json 围栏，JSON.parse；校验每个 id 都在 standardItems 里，result 合法；缺失项补 {result:'unknown', evidence:'审计输出缺少该条'}；校验失败 throw code='bad-audit-output'
```

`lib/inventory.js`
```js
export async function listLocalSkills(extra = [])  // 扫描 skillsHome(): 目录含 SKILL.md → {name, description, path, writable:true, source:'user'}；flat md 也列；extra（host 传来的 ctx.skills.list() 里不属于 user 目录的）作为 writable:false 追加
```

`lib/github.js`
```js
export async function syncPublished({ settings, skillName, sourceDir, files, commitMessage, action = 'upsert' })
// settings.github = { repoDir, enabled:true }；缺/未配 → { status:'unconfigured' }
// 把 sourceDir 同步到 <repoDir>/<skillName>/（删除该目录再复制），git add -A，git commit -m，git push
// 返回 { status:'synced'|'failed'|'unconfigured', detail }
```
（`action='delete'` 时移除目录并提交。）

### B 层宿主适配（`lib/host.js`）

```js
export function createHost(ctx)  // 读取 DSH 服务，返回下面这些方法；测试时可替换
```

方法：
- `createSession(cwd?)` → sessionId：用 `ctx.get('sessionController').create({ cwd })`；若服务不存在抛错 `no-session-controller`。
- `prompt(sessionId, text)` → 调 `sessionController.prompt({ sessionId, mode:'queue', content:[{type:'text', text}], requestId: 'studio-'+randomUUID() }, signal)`；prompt 返回后等 agent idle：`await ctx.get('agents').get(sessionId)?.whenIdle()`（带超时 10 分钟）。
- `readEvents(sessionId)` → `ctx.get('sessions').get(sessionId)?.snapshotEvents()`；拿不到抛 `session-cold`。
- `lastAssistantText(sessionId)` → 从 events 取最后一条 assistant/message 的 text 块拼接。
- `llmOnce({ system, prompt })` → 用 `ctx.get('llm').stream({ provider, model, system, messages:[{ role:'user', content:[{type:'text', text: prompt}] }], maxTokens: 4000, signal })`，累计 `text-delta` 文本，返回全文；provider/model 取设置里 roles.auditor，否则 `ctx.get('agentDefaultModel').currentSelection()`；流式异常向上抛。
- `listSkills()` → `ctx.get('skills').list({})`（拿不到返回 []）。

> 实现时必须先探查真实 DSH API（`D:\dsh\node_modules\.pnpm\...` 里的类型定义与 `dsh-better-sidebar/lib/index.js`、`dsh-api-session-controller`）。如果上面的签名与真实 API 不符，以真实 API 为准并在 commit message 里写明。`sessionController` 服务名见 `@deepseek-ai/dsh-api-session-controller` 的 `Context` 声明。

**创造者会话协议（内核版，无自定义工具）**：每个项目一个 creator 会话，创建时通过 `agent.inject(createUserMessage({...}))` 塞入一段「创造者须知」：
```
你是 skill 创造台的「skill 创造者」。你负责为这个项目写 skill 文件并替它写达标标准。
- skill 目录：<绝对路径>（写 SKILL.md，frontmatter 要 name 与 description：name 必须等于 <skillName>）
- 标准文件：<projects/<id>/standard.json>（JSON: {"items":[{"id":"s1","text":"…"}]}，用「在什么情况下，应该发生什么、可通过/不可通过」的句式写；不写进 SKILL.md）
- 改完 skill 文件后不需要做别的，工位会自动记录新版本。
- 不要改 skill 目录以外的文件，除了标准文件。
```
若 `inject` 不可用或类型不对，就把它作为第一条对话消息发送（`followup`），但要记录在 README。
同理，试验会话是普通 DSH 会话（`createSession(cwd)`），不注入任何东西。

### HTTP 路由（`lib/http.js`，`makeRoutes(host)`）

| 路由 | 入参 | 行为 |
|---|---|---|
| `POST /api/skill-studio/state` | `{}` | 返回 `{ projects: [summary], currentId, settings: { github: {repoDir} 等 } }` |
| `POST /api/skill-studio/project/create` | `{ displayName, description, skillName? }` | 生成 skillName（缺省用 displayName 或 `studio-skill-<rand>`，校验 kebab）；createProject；ensureSkillDir；recordVersion?（初始空版本不记）；建 creator 会话并注入须知；保存 creatorSessionId；返回 project |
| `POST /api/skill-studio/project/import` | `{ skillName, displayName? }` | 该 skill 必须在技能库且可写；createProject(originType:'existing', originalName:skillName)；把技能目录当前内容快照成 v1（by:'import'）；建 creator 会话；返回 project |
| `POST /api/skill-studio/project/current` | `{ id }` | settings.currentId = id |
| `POST /api/skill-studio/project/delete` | `{ id }` | 仅草稿：删项目数据（不删技能目录）|
| `POST /api/skill-studio/project/get` | `{ id }` | 返回 `{ project, report: 最近对齐报告 or null, score: scoreView, gate, standard }` |
| `POST /api/skill-studio/project/sync` | `{ id }` | `syncProject(id)`：syncStandardFile + recordVersion（by 依据：若 creatorSessionId 会话最后活动？v0 统一 by:'creator'，若 skill 文件的修改不是通过 API `/file/save` 触发则无法分辨——手动保存走 save 路由并显式 by:'manual'）。返回最新 project |
| `POST /api/skill-studio/creator/message` | `{ id, text }` | prompt(creatorSessionId, text)；返回 `{ reply }`（并在 prompt 前先 `syncProject(id)`，prompt 后再 `syncProject(id)`；首次出现 v1 且无轮次 → 自动建试验会话+round1） |
| `POST /api/skill-studio/creator/notify` | `{ id, text }` | 把一条系统通知发给创造者并等回复（用于报告、手动改文件）|
| `POST /api/skill-studio/round/start` | `{ id }` | 已有 open round 则返回它；否则建新试验会话（createSession，记 project.testSessionId），openRound(project, currentVersion)，回填 sessionId，保存 |
| `POST /api/skill-studio/round/prompt` | `{ id, text }` | 把 text 作为用户消息发给当前 open round 的试验会话；返回 `{ ok }` |
| `POST /api/skill-studio/round/transcript` | `{ id }` | 返回当前轮（或指定 `round`）的转录文本（live 读取，cold 则读快照）|
| `POST /api/skill-studio/round/accept` | `{ id }` | 当前 open round 且 standard 非空且 currentVersion>0：syncProject；读 events→eventsToTranscript→存快照；buildAuditorPrompt→llmOnce→parseAuditorOutput；写 reports/r<n>.json；acceptRound；把报告摘要 `summarizeReportForCreator` 作为通知发给创造者并等回复；返回 `{ report, creatorReply, score }` |
| `POST /api/skill-studio/round/reopen` | `{ id }` | 当前 open round 作废（void）；新开一轮同版本 |
| `POST /api/skill-studio/round/next` | `{ id }` | syncProject 后若无 open round：开新轮（用当前版本）|
| `POST /api/skill-studio/file/tree` | `{ id }` | 技能目录文件列表 |
| `POST /api/skill-studio/file/read` | `{ id, path }` | 文本内容 |
| `POST /api/skill-studio/file/save` | `{ id, path, content }` | 写文件；recordVersion(by:'manual', changeNote:'手动修改')；返回 `{ diff: {added,removed,changed}, version, creatorReply }`；同时发通知给创造者 `手动改了 skill 文件：<path>（+a −r ~c），请查看并说明它与达标标准的关系、对下一轮的影响` |
| `POST /api/skill-studio/file/delete` | `{ id, path }` | 删文件 + recordVersion + 通知创造者 |
| `POST /api/skill-studio/file/write` | `{ id, path, content }` | 给创造者/极客用的写文件口（不通知创造者；下一次 sync 记版本）——v0 可省略，与 save 合并 |
| `POST /api/skill-studio/inventory/list` | `{}` | 本机 skill 清单（合并 host.listSkills 的非 user 来源）|
| `POST /api/skill-studio/publish/preview` | `{ id, skillName?, description? }` | 返回 `{ gate, nameConflict, fields: {skillName,description,displayName}, version }` |
| `POST /api/skill-studio/publish` | `{ id, skillName?, description?, mode?: 'replace'|'coexist' }` | 写 SKILL.md frontmatter 的 description（若改了）；设置 status:'published'、publishedVersion=currentVersion；调 github.syncPublished（未配 → status:'unconfigured'）；返回 `{ project, sync }` |
| `POST /api/skill-studio/settings/get` | `{}` | 设置（github.repoDir, roles）|
| `POST /api/skill-studio/settings/set` | `{ github?, roles? }` | 写 `skill-studio/settings.json` |

（v0 简化：变种/挪出原版（`project/variant`、`archive`）与 `publish mode=replace/coexist` 可以只做「记录名称冲突」；**任务 10** 负责变种挪出/还原。）

---

## 任务清单（按顺序，每任务结束 commit）

### Task 1: 骨架 + 路径 + 项目存储
- Files: create `package.json`, `cordis.patch.yml`, `lib/paths.js`, `lib/project-store.js`, `tests/paths.test.mjs`, `tests/project-store.test.mjs`, `.gitignore`（忽略 `node_modules`、`.test-tmp`）
- Tests: 路径覆盖 `SKILL_STUDIO_HOME`；createProject 重名报错 `name-taken`；load/save/list/delete roundtrip；非法 skillName 报错。
- Run: `node --test tests/`

### Task 2: skill 文件与版本
- Files: `lib/skill-files.js`, `lib/versions.js`, `tests/skill-files.test.mjs`, `tests/versions.test.mjs`
- Tests: snapshotDir/copyDir/hashDir/diffStat/safeRelPath 拒绝 `../x`；recordVersion 同内容返回 null、改内容后产生 v2；restoreVersionAsNew 回退并记 v3。
- interfaces: 见上。

### Task 3: 标准 + 轮次 + 成绩对齐
- Files: `lib/standard.js`, `lib/rounds.js`, `lib/scoring.js`, 相应 tests
- Tests: syncStandardFile 首次写不增/增 revision、内容不变不增；alignedReport 在版本或标准变化后返回 null；publishGate 全过 ok、有 fail 或 unknown 不 ok、stale 时 stale=true；round open/accept/void 状态流转。

### Task 4: 会话转录 + 审计提示词 + 解析
- Files: `lib/transcript.js`, `lib/audit.js`, `tests/transcript.test.mjs`, `tests/audit.test.mjs`
- tests: 合成事件数组（user/message source.kind user / assistant/message text / tool/call / tool/result）→ 文本包含关键内容；parseAuditorOutput 容错：去围栏、缺项补 unknown、result 非法报 bad-audit-output、id 未知报错。

### Task 5: 本机清单 + GitHub 同步
- Files: `lib/inventory.js`, `lib/github.js`, tests
- tests: 在临时 DSH_HOME 建两个 skill 目录 + 一个 flat md + 一个非 skill 目录 → 清单内容与 writable；github：临时裸仓库（`git init --bare`）做远端 → syncPublished 后克隆出来验证文件与 commit；未配置返回 unconfigured。

### Task 6: HTTP 路由（纯内存 host fake）
- Files: `lib/http.js`, `tests/http.test.mjs`（用 `node:http` 起临时服务 + fetch 调用；host 用 fake 实现：createSession 返回自增 id、prompt 记录、readEvents 返回合成事件、llmOnce 返回固定 JSON、listSkills 返回 []）
- 覆盖：project/create → project/import → round/start → round/prompt → round/accept → creator notify 记入 → file/save → publish。用真 `makeRoutes(host)`；请求需带 `content-type: application/json`，路由要像 project-notes 那样做同源检查可省（v0 不做）。

### Task 7: DSH 宿主适配 + 插件入口 + CLI
- Files: `lib/host.js`, `lib/index.js`, `scripts/studio.mjs`, `README.md`
- `lib/index.js`：`export const name = 'skill-studio'`；`export const inject = ['webServer']`；`apply(ctx)` → `ctx.inject(['webServer'], scope => { const routes = makeStudioRoutes(createHost(ctx)); scope.effect(() => { const disposers = routes.map(r => scope.webServer.register(r)); return () => disposers... }) })`。
- `scripts/studio.mjs`：`node scripts/studio.mjs <method> <jsonBody>` 发 POST 到 `http://127.0.0.1:3080/api/skill-studio/<method>`，打印 JSON。必须能设 `STUDIO_BASE`。
- README：操作手册（路由清单、造一个 skill 的完整 curl/CLI 流程）。
- 自测：`node --check` 所有文件；动态 import 入口（若无 DSH ctx 仅检查导出）。

### Task 8: 活体验收（跑在真 DSH 上）
- 用 `dev_inject_plugin` 注入 `D:\插件创造\skill创造台`，用 CLI 走一遍：
  1. `project/create` 一个样例（如 `studio-demo-hello`）
  2. `creator/message`: 「做一个 skill：当用户说『打个招呼』时，用固定格式回复：先一句话问候 + 列出三条今天宜做的事。再为它写 3 条可判定的达标标准。」
  3. `creator/message` 或 `project/get` 确认 SKILL.md 与 standard.json 生成、round1 自动建立
  4. `round/prompt`: 一句用户消息触发它
  5. 等 idle，`round/transcript` 看记录
  6. `round/accept` 拿报告与创造者回复
  7. 必要时 `file/save` 手动改一处 → 确认版本+通知
  8. `round/next` / `publish`
- 把每一步 JSON 与关键文本摘要贴出来。
- 失败时改代码或 API 对齐（以真 DSH 为准），记录在 README 的「实测修正」。

### Task 9: 清理样例
- 发布验证完成后，把样例 skill 从 `$DSH_HOME/skills` 和 studio 数据中删掉（或保留但明确告诉验收人它的名字与路径）。不能留下会影响日常会话的半成品——除非 YG 要求保留。

---

## Review Focus（隐含风险，测试要覆盖）

- **成绩对齐**：改版本或改标准后旧报告不得算「全过」。Task 3 测。
- **路径逃逸**：文件读写接口 `path` 带 `..` 或绝对路径。Task 2 测。
- **标准文件不是 SKILL.md 的一部分**：确认 versions 快照只含技能目录、不把 standard.json 拷进技能目录。Task 2/3 测。
- **名字冲突**：发布到已有技能名时报错而不是覆盖。Task 3/6 测。
- **GitHub 失败不挡本地发布**：Task 5/6 测。
- **空/缺失字段**：审计输出缺项、标准为空时 accept 报错（`no-standard`）。Task 4/6 测。

---

## 已知不确定（实现时查证）

- `sessionController.prompt` 的 `signal` 参数与 `requestId` 格式（查 `dsh-api-session-controller/lib/types/types.d.ts`）。
- `ctx.agents.get(sessionId)` 与 `ctx.sessions.get(sessionId)` 的可用性、`whenIdle()` 超时行为。
- `ctx.llm.stream` 的请求消息是否接受纯对象 `{role:'user', content:[{type:'text',text}]}`（否则用 `createUserMessage`）。
- 创造者会话的「创造者须知」注入方式：`agent.inject` 是否可用（否则以首条消息发送）。
- 插件注入后 `webServer.register` 的路由形状（照抄 `dsh-project-notes/lib/index.js`）。
