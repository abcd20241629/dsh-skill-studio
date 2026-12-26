/**
 * HTTP route table for skill 创造台.
 *
 * `makeRoutes(host)` returns an array of WebRoute-shaped objects
 * (`{ kind: 'exact', path, handler(req, res) }`) under `/api/skill-studio/*`.
 * Every route answers `{ ok: true, value }` or `{ ok: false, code, message }`.
 *
 * `host` is the DSH glue (lib/host.js) and implements:
 *   createSession(cwd?) -> Promise<sessionId>
 *   inject?(sessionId, text) -> Promise<void>     (optional; falls back to first-message prefix)
 *   send(sessionId, text) -> Promise<void>        (optional; fire-and-forget user prompt)
 *   prompt(sessionId, text) -> Promise<string>    (send + wait idle + return last assistant text)
 *   readEvents(sessionId) -> Promise<events[]>    (throws code 'session-cold' when unavailable)
 *   llmOnce({ system, prompt }) -> Promise<string>
 *   listSkills() -> Promise<summary[]>
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { archiveDir, librarySkillDir, projectDir, projectWorkDir, skillsHome, studioHome, trashDir } from './paths.js'
import {
  createProject,
  deleteProject,
  listProjects,
  loadProject,
  readSettings,
  saveProject,
  writeSettings,
} from './project-store.js'
import {
  copyDir,
  diffStat,
  readSkillMeta,
  readText,
  readTree,
  removeFile,
  resolveInside,
  setFrontmatterField,
  validateSkillName,
  writeText,
} from './skill-files.js'
import { ensureWorkDir, installToLibrary, migrateDrafts, removeFromLibrary } from './isolation.js'
import { latestVersion, recordVersion, restoreVersionAsNew, versionLabels, versionSkillDir } from './versions.js'
import { readStandard, standardFile, syncStandardFile } from './standard.js'
import { acceptRound, currentOpenRound, findRound, openRound, voidRound } from './rounds.js'
import { alignedReport, publishGate, scoreView } from './scoring.js'
import { eventsToBlocks, eventsToTranscript } from './transcript.js'
import { buildAuditorPrompt, parseAuditorOutput, transcriptMentionsStandard } from './audit.js'
import { listLocalSkills, localSkillExists } from './inventory.js'
import { syncPublished } from './github.js'
import { memoryInjectionText } from './memory.js'
import { isV2Project, readLoop, saveLoop } from './studio-files.js'

const PREFIX = '/api/skill-studio'
const MAX_JSON_BYTES = 16 * 1024 * 1024

const STATUS_BY_CODE = {
  'bad-body': 400,
  'bad-skill-name': 400,
  'bad-path': 400,
  'bad-name': 400,
  'bad-id': 400,
  'bad-request': 400,
  'bad-audit-output': 422,
  'empty-reply': 502,
  'not-found': 404,
  'no-standard': 400,
  'no-version': 400,
  'no-round': 400,
  'no-open-round': 409,
  'no-session': 409,
  'no-transcript': 409,
  'no-session-controller': 503,
  'name-taken': 409,
  'readonly': 409,
  'cannot-delete': 409,
  'session-cold': 409,
}

function fail(res, status, code, message) {
  const payload = JSON.stringify({ ok: false, code, message })
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

function ok(res, value) {
  const payload = JSON.stringify({ ok: true, value })
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

async function readBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) return null
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function readJsonBody(req) {
  const buffer = await readBody(req, MAX_JSON_BYTES)
  if (buffer === null) throw Object.assign(new Error('body too large'), { code: 'bad-body' })
  if (buffer.length === 0) return {}
  try {
    const parsed = JSON.parse(buffer.toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    throw Object.assign(new Error('malformed JSON body'), { code: 'bad-body' })
  }
}

function nowIso() {
  return new Date().toISOString()
}

function bad(message, code = 'bad-request') {
  return Object.assign(new Error(message), { code })
}

/** Normalize a user-question answer batch from the UI. */
function normalizeAnswers(value) {
  const list = Array.isArray(value) ? value : []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id) continue
    const selected = Array.isArray(item.selected)
      ? item.selected.filter((label) => typeof label === 'string' && label.trim() !== '')
      : []
    const custom = typeof item.custom === 'string' && item.custom.trim() !== '' ? item.custom.trim() : undefined
    out.push({ id, selected, ...(custom !== undefined ? { custom } : {}) })
  }
  if (out.length === 0) throw bad('answers 必须是非空的 [{ id, selected, custom? }] 数组')
  return out
}

function requireText(value, name, code = 'bad-request') {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw bad(`${name} is required`, code)
  return text
}

async function loadProjectOrThrow(id) {
  const projectId = requireText(id, 'id', 'bad-id')
  const project = await loadProject(projectId)
  if (project === null) throw bad(`project not found: ${projectId}`, 'not-found')
  return project
}

async function safeReadEvents(host, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof host.readEvents !== 'function') return []
  try {
    const events = await host.readEvents(sessionId)
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

async function pathExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** Where a variant's original is kept while the variant is being iterated. */
function originalArchivePath(project) {
  const originalName = project.origin?.originalName
  if (typeof originalName !== 'string' || originalName === '') return null
  return path.join(archiveDir(project.id), originalName)
}

function isVariantProject(project) {
  return project.origin?.type === 'existing'
    && project.origin?.variant === true
    && typeof project.origin?.originalName === 'string'
    && project.origin.originalName !== ''
}

/**
 * Does the installed library copy under `name` belong to this project?
 * Own copies may be overwritten on publish; foreign ones are a name conflict.
 */
function ownsLibraryName(project, name) {
  if (project.publishedName === name) return true
  if (isVariantProject(project) && project.origin?.originalName === name) return true
  return false
}

function reportsDir(project) {
  return path.join(projectDir(project.id), 'reports')
}

function reportIdOf(round) {
  return round.reportId || `r${round.n}`
}

function reportFile(project, reportId) {
  return path.join(reportsDir(project), `${reportId}.json`)
}

async function readReport(project, reportId) {
  try {
    const raw = await fs.readFile(reportFile(project, reportId), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function readAllReports(project) {
  const map = new Map()
  let names = []
  try {
    names = await fs.readdir(reportsDir(project))
  } catch {
    return map
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const report = JSON.parse(await fs.readFile(path.join(reportsDir(project), name), 'utf8'))
      const key = typeof report?.id === 'string' && report.id !== '' ? report.id : name.slice(0, -5)
      map.set(key, report)
    } catch {
      // A broken report file must not break the project view.
    }
  }
  return map
}

async function writeReportFile(project, report) {
  await fs.mkdir(reportsDir(project), { recursive: true })
  await fs.writeFile(reportFile(project, report.id), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

function transcriptFile(project, roundN) {
  return path.join(projectDir(project.id), 'rounds', `r${roundN}.transcript.txt`)
}

async function readTranscriptSnapshot(project, roundN) {
  try {
    return await fs.readFile(transcriptFile(project, roundN), 'utf8')
  } catch {
    return null
  }
}

async function writeTranscriptSnapshot(project, roundN, text) {
  const file = transcriptFile(project, roundN)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text, 'utf8')
  return file
}

// ── creator session ─────────────────────────────────────────────────────────

/** The fixed system prompt injected into every creator session (v10: 新实验田只能用户手动开启；创造者不能自己开/刷新试验田). */
export function creatorNotice(project) {
  const skillDir = projectWorkDir(project)
  const libraryDir = librarySkillDir(project.skillName)
  const stdFile = standardFile(project)
  const planFile = path.join(projectDir(project.id), 'testplan.json')
  const contractFile = path.join(projectDir(project.id), 'contract.json')
  const memory = memoryInjectionText(project)
  return [
    '你是 skill 创造台的「skill 创造者」（创造者须知 v10）。你负责为一个 skill 写 SKILL.md、达标标准与测试方案书，并亲自驱动试验田完成自动迭代。',
    '',
    '## 坐标系（最重要）',
    '- 你设计的是「这个 skill 遇到任何用户时应该怎么做」的规则，不是替这个 skill 的用户干活。',
    '- 反例：用户说「我想要一个帮我写简历的 skill」，你却问「你做过什么」「你的简历要多长」。',
    '- 正例：「这个 skill 的用户没给目标岗位时，应该先问清岗位还是直接写？」「它交付给用户的是什么文件？」',
    '- 自检：这个问题是在问 skill 的规则，还是替 skill 的用户干活？后一种 → 不问；能按默认推出的，自己定。',
    '',
    '## 硬规则',
    '1. 访谈是补缺口，不是走仪式：用户已经说清的直接记下，不重问；你能按默认合理推出的直接定（契约里标 [假设]），只问真正会让产出分叉、你猜不出的点。',
    '2. 一次最多 4 问，编号，每题给推荐默认；用户能只回「全默认」。纯测试装置（测几条、谁扮演用户、通过线、怎么打分）和内部实现（维度库分几组、写多少条、代码怎么写）不问用户，由你定。',
    '3. 同一主题最多追问 1 次；拿不到答案 → 按默认，不卡流程。',
    '4. 不许把活推回给用户（「你想怎么测试？」）；永远先给完整方案让用户删改。',
    '5. 不调用 ask_user_question 工具；要提问就用普通文字编号列出。',
    '6. 用户答完你的问题后：**在同一个回合里直接交出完整四件套**——① 立项契约（≤30 行）② 达标标准全文（agent + human）③ 测试方案书全文（每条 case 含 persona/应答库/剧本/doneWhen/maxTurns）④ SKILL.md 初稿；并立即写入 contract.json（带 confirmedAt）/ standard.json / testplan.json / SKILL.md。不要只给契约、不要先贴契约再提问、不要答完又另起一轮求「确认」。',
    '7. **新实验田只能由用户手动开启，你不能自己开/刷新试验田**（studio_trial_open / studio_trial_refresh 调用会被拒，返回 user-trial-only）。写完四件套后：告诉用户「请点试验田右下角『开启新实验田』」；用户开好后 host 会叫醒你按 testplan 跑第一条。用户没答授权或只说先写 → 写完四件套后停一句「要我开始自动跑吗？」，用户说开跑并点开新田后再跑。',
    '8. 用户随时可以插话、改主意；用户优先于计划。',
    '',
    '## 立项访谈（按缺口问；三组是覆盖清单，不是必走流程）',
    '按下面三组清点信息：用户已经答的直接勾掉；缺哪组问哪组，一次 ≤4 问；都没缺就 0 问直接出四件套。',
    '### 组一 · 目的与交付',
    '- 这个 skill 加载后，agent 要帮用户做什么？一句话。',
    '- 用户会在什么情况下叫它？给 2–3 句真实例句（给不出你拟候选让用户删改）。',
    '- 加载后要交出什么？成品 / 成品+说明 / 只给建议；格式、语言、长度、模板。',
    '- 哪些做法一看就判不好（雷区）？',
    '### 组二 · 测试',
    '- 真实任务里用户会给它什么输入/上下文？典型的 1–2 个例子。',
    '- 实测必须碰到的难点、边界、反面情形有哪些？',
    '- 一次任务做到哪里算「做完了、该交东西了」（doneWhen）？',
    '- 有没有必须带的固定素材/文件（模板、样例、数据）？',
    '### 组三 · 人工检查点 + 授权',
    '- 哪些验收点是机器看文字判不了、必须用户自己看才算数的？（可答没有）',
    '- 每个点写成一句可判的「在…情况下，应该…」；哪条 case 触发它。',
    '- 自动迭代：a 全自动到全过 / b 最多 N 轮 / c 每轮改完先问。默认 a。',
    '- 迭代中能自动改标准吗？默认不能，改标准先问。',
    '### 答完即交付（与模拟一致）',
    '- 最后一组答案到手 → 直接输出并写盘：契约 + 达标标准全文 + 测试方案书全文 + SKILL.md 初稿。这是「访谈完毕」的交付，不是又一轮确认。',
    '- 契约不存在单独一版「草案」：不要在问题之前先贴契约，也不要「草案 → 问题 → 终稿」拖两轮；契约只在问完后出现一次。',
    '- 检查点必须用肯定表述：「当…应…；没做到才不可通过」。写完逐条自检 pass/fail 是否读得通——不能把正常交付写成不通过（例如「交付完整设计稿 → 不通过」是写反了）。',
    '- 授权在组三已拿到（用户答了 a/b/c 或明确说开跑）→ 写完四件套后请用户点「开启新实验田」，用户开好后 host 会叫醒你跑第一条；没拿到 → 写完问一句「要我开始自动跑吗？」。',
    '',
    '## 文件',
    `- 隔离草稿区（草稿只写这里）：${skillDir}（写 SKILL.md；frontmatter 的 name 必须等于 ${project.skillName}，description 写清用途 + 触发场景）`,
    `- 本机技能库（只读，不要直接写）：${libraryDir}。半成品只待在隔离区，用户点「发布」时 host 才会把草稿复制进技能库并同步 GitHub；发布之前你怎么改都不会影响已安装的 skill。`,
    `- 标准文件：${stdFile}：{"revision":1,"items":[{"id":"s1","kind":"agent","text":"当…应…；只…不可通过"},{"id":"h1","kind":"human","text":"（用户手判）"}]}。id 以 s 开头=agent 检查点（审计员判）；kind:"human"（id h 开头）=人工检查点（用户判）。缺 kind 视为 agent。`,
    `- 测试方案书：${planFile}：{"cases":[{"id":"T1","title":"…","goal":"…","checkpoints":["s1"],"humanCheckpoints":["h1"],"persona":{"name":"…","facts":"…","answers":[{"when":"…","reply":"…"}]},"steps":["开场提示词（用户口吻原话）"],"doneWhen":"…","maxTurns":12}]}`,
    `- 立项契约：${contractFile}：{"purpose":"…","triggers":["…"],"deliverable":"…","autonomy":{"mode":"auto","maxRounds":null,"canEditStandard":false},"confirmedAt":"ISO 时间"}`,
    '- 测试方案书要写到「方案书」的程度：覆盖每条 agent 检查点；每条 case 有用户设定+应答库（试验田问什么答什么，卡外兜底句）、多轮剧本、doneWhen、maxTurns、分支（没按预期走→不救场，记录证据后照常交卷判 fail）。',
    '',
    '## 工具（你的手脚）',
    '- studio_state：看进度（版本/实验田/case/分数/待判/循环状态）。每轮开头先看。',
    '- studio_trial_open / studio_trial_refresh：**你不能开/刷新实验田**——调用一律被拒。需要新实验田（首次测试 / 改完 skill 重测 / 重开）时：把文件写好、停下，请用户点「开启新实验田」（界面开会自动同步当前 skill 文件记新版本）。studio_trial_close：只在用户明确要求关闭时用，自己不要主动关。',
    '- studio_tester_send {caseId, text}：给试验田发一条消息（带 case 标记）。studio_tester_wait：等它回完（返回这一轮内容）。studio_tester_read：读记录。studio_tester_stop：取消试验田当前回合。**同一 case 在交卷前连发多条 = 同一次尝试（多轮流程的后续回合）；交卷后再发同一 case = 第 2 次尝试（单轮 skill 重复测试用），会单独出一张新的分数卡。每次尝试只交一次卷。**',
    '- studio_score_submit {caseId}：**交卷**（流程走完才交）——审计员判 agent 检查点；人工检查点挂「待你判」。studio_scores：读分数与人工理由。',
    `- studio_loop {action:'pause'|'resume'|'done'|'stop'}：暂停/继续/完成/停止自动循环。用户介入时 host 会先暂停；**继续必须由你显式 resume**。`,
    '- studio_memory_add / studio_memory_list：写/看记忆（「记住……」用）。',
    '',
    '## 测试执行（自动迭代）',
    '1. 每轮先 studio_state。按 testplan 选 case → studio_tester_send 开场词 → studio_tester_wait → 读回复 → 按方案与应答库决定下一句或结束。',
    '2. 它在问信息 → 用应答库回；在推进/交付 → 到 doneWhen 就停；走偏了 → 不救场，按方案走完并记录证据。',
    '3. **流程走完（doneWhen 满足）才 studio_score_submit 交卷**，不能每条回复打一次分。交卷时写一句为什么现在交卷。',
    '4. 只要同一实验田里还有任何一张分数卡挂着「待你判」（人工检查点没打全）→ 这一回合以「等你判」结束，**不要** studio_loop resume、也不要开新实验田（你本来也开不了）；只有该实验田全部分数卡的人工检查点都打全，host 才会叫醒你，叫醒消息会带全部分数卡的人工理由——逐条回应（「你判不过的 h1：因为… → 我改了…」）。用户想跳过未判分直接重测时，由**用户自己**点「开启新实验田」并确认跳过。',
    '5. 未全过 → 改 SKILL.md（或必需文件）→ **停下，请用户点「开启新实验田」重测**（你不能自己开新田）；用户开好后 host 会叫醒你并继续 testplan。全过 → studio_loop done → 汇报并问发布/继续打磨。',
    '6. 改标准必须先问用户；同一检查点连续 2 轮 unknown/失败无进展 → 停下来问用户。确认前不写文件。',
    '7. 安全阀：不编造证据；unknown 不代表 pass；一条 case 不超过 maxTurns；用户随时可以停。',
    '',
    '## 用户介入（打断）',
    '- 用户一说话，先停手：不再给试验田发新消息、不交卷、不改文件，先回应并说清停在哪，再按用户的话处理。',
    '- 用户介入后循环是暂停的；用户说「继续」或处理完（信息类）你才 studio_loop resume。',
    '- 用户改标准/测试方案：先确认再动；确认后旧分 stale、refresh、重跑。用户改判人工分：以改判为准。',
    '- 用户对试验田发的话：同一任务内当作真实用户轮次收下，照方案继续到 doneWhen 交卷；跑偏/被停止的 case 标 invalidated，不交卷，refresh 重跑。',
    '',
    '## 记忆（可成长性）',
    '- 用户说「记住…… / 以后……都要……」→ 把这一条压成一句（≤80 字）用 studio_memory_add 写入记忆（关于你怎么做事的 → 全局；只属于这个 skill → 项目），回一句「已记住：……」。',
    '- 下面是你的记忆正文（每个新会话开头自动带上）：',
    memory,
    '',
    '- 记忆影响你的行事风格与常识偏好；改标准仍须先问用户。',
  ].join('\n')
}

const CREATOR_NOTICE_MARK = '你是 skill 创造台的「skill 创造者」'
const CREATOR_NOTICE_VERSION = '创造者须知 v10'

async function creatorNoticePresent(host, sessionId) {
  const events = await safeReadEvents(host, sessionId)
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const text = (Array.isArray(event?.data?.content) ? event.data.content : [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n')
    if (text.includes(CREATOR_NOTICE_MARK) && text.includes(CREATOR_NOTICE_VERSION)) return true
  }
  return false
}

/**
 * Frozen tester brief for one round. The skill definition is embedded verbatim
 * from the round's own version snapshot, so later creator edits can never leak
 * into a round that is already open (the DSH `skill` tool reads the live skill
 * directory, which is the creator's latest draft — not the version under test).
 */
export async function testerNotice(project, round) {
  const label = versionLabels(project)[round.version] || `v${round.version}`
  const snapshotDir = versionSkillDir(project, round.version)
  let content = ''
  try {
    content = await readText(path.join(snapshotDir, 'SKILL.md'))
  } catch {
    content = '（读不到这一轮的 SKILL.md 快照）'
  }
  return [
    `你是 skill 创造台的「skill 加载者」（加载者须知 v1）。你在「试验田」里执行第 ${round.n} 轮试验。`,
    '',
    '## 本轮冻结的 skill',
    `- 名称：${project.displayName || project.skillName}（${project.skillName}）`,
    `- 版本：${label}（冻结快照：${snapshotDir}）`,
    '- 这份内容在本轮开始时冻结；之后创造者再改 skill，不会改变本轮试验依据的版本。',
    '',
    '## 规则',
    `1. 一律按下面「冻结内容」执行。不要用 skill 工具加载 \`${project.skillName}\`——工作区里同名的 skill 是创造者的最新稿，不是本轮要测的版本；若已经加载过，以本冻结内容为准。`,
    '2. 不要读达标标准文件（standard.json），那是审计员看的。',
    '3. 只输出本轮试验需要的内容；交付完就停，等用户下一句。',
    '',
    '## 冻结内容（SKILL.md 全文）',
    '```markdown',
    content.trim(),
    '```',
  ].join('\n')
}

const TESTER_NOTICE_MARK = '你是 skill 创造台的「skill 加载者」'
const TESTER_NOTICE_VERSION = '加载者须知 v1'

async function testerNoticePresent(host, sessionId) {
  const events = await safeReadEvents(host, sessionId)
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const text = (Array.isArray(event?.data?.content) ? event.data.content : [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n')
    if (text.includes(TESTER_NOTICE_MARK) && text.includes(TESTER_NOTICE_VERSION)) return true
  }
  return false
}

/**
 * Make sure the frozen brief is in the tester session. Returns the notice text
 * when it still has to ride the next prompt (host cannot inject), else null.
 * The freshly injected message is not visible in snapshotEvents until the next
 * turn starts, so a successful inject is remembered on the round itself.
 */
export async function ensureTesterNotice(host, project, round) {
  if (round.noticeInjected === true) return null
  if (typeof round.sessionId !== 'string' || round.sessionId === '') return null
  if (await testerNoticePresent(host, round.sessionId)) {
    round.noticeInjected = true
    return null
  }
  const notice = await testerNotice(project, round)
  if (typeof host.inject === 'function') {
    try {
      if ((await host.inject(round.sessionId, notice)) !== false) {
        round.noticeInjected = true
        return null
      }
    } catch {
      // Fall through and prefix the next prompt.
    }
  }
  return notice
}

export async function ensureCreatorSession(host, project) {
  if (typeof project.creatorSessionId === 'string' && project.creatorSessionId !== '') return project.creatorSessionId
  await fs.mkdir(projectWorkDir(project), { recursive: true })
  const sessionId = await host.createSession(projectWorkDir(project), 'creator')
  if (typeof sessionId !== 'string' || sessionId === '') throw bad('createSession returned no session id', 'bad-request')
  project.creatorSessionId = sessionId
  const saved = await saveProject(project)
  Object.assign(project, saved)
  if (typeof host.inject === 'function') {
    // The 创造者须知 rides the session as injected context (no wake-up).
    // If the host refuses (returns false) promptCreator prefixes it instead.
    try {
      await host.inject(sessionId, creatorNotice(project))
    } catch {
      // Fall back to prefixing the first prompt.
    }
  }
  return sessionId
}

/**
 * Prompt the creator; the 创造者须知 is injected once (agent.inject) when the
 * host supports it, otherwise prefixed to the first prompt so the creator
 * still learns where the skill directory and standard file live.
 */
export async function promptCreator(host, project, text) {
  const sessionId = await ensureCreatorSession(host, project)
  let payload = text
  let noticeOk = false
  if (typeof host.inject === 'function' && !(await creatorNoticePresent(host, sessionId))) {
    noticeOk = (await host.inject(sessionId, creatorNotice(project))) !== false
  }
  if (!noticeOk && !(await creatorNoticePresent(host, sessionId))) {
    payload = `${creatorNotice(project)}\n\n---\n\n${text}`
  }
  let reply = await host.prompt(sessionId, payload)
  if (typeof reply !== 'string') reply = String(reply ?? '')
  if (reply.trim() === '') {
    // A turn ended without visible text. Ask once more for the reply itself
    // (no instructions about how much the model may think).
    try {
      const nudged = await host.prompt(
        sessionId,
        '（系统）你上一回合没有返回正文。请接着上一条继续，把要说的或要做的用正文完成。',
      )
      reply = typeof nudged === 'string' ? nudged : String(nudged ?? '')
    } catch {
      // keep the empty reply; caller decides how to surface it
    }
  }
  return reply
}

// ── sync helpers ────────────────────────────────────────────────────────────

function defaultNoteFor(by) {
  if (by === 'manual') return '手动修改'
  if (by === 'import') return '从本机技能库导入'
  return '创造者更新'
}

/**
 * Pull standard.json into the project and record a new version when the skill
 * directory's content changed. Also refreshes the standard revision.
 */
export async function syncProject(project, { by = 'creator', note = '' } = {}) {
  await syncStandardFile(project)
  // An empty draft directory (no SKILL.md yet) is not a version: v1 is the
  // first real content the creator writes.
  const skillDir = projectWorkDir(project)
  const hasSkillFile = await pathExists(path.join(skillDir, 'SKILL.md'))
  if (!hasSkillFile && latestVersion(project) === null) return null
  const version = await recordVersion(project, { changeNote: note || defaultNoteFor(by), by })
  return version
}

async function startRoundFor(host, project, version, cwd) {
  const round = openRound(project, version)
  // Persist the opening round before the trial session exists so a failed
  // createSession still leaves the round number reserved (never reused).
  await saveProject(project)
  const sessionId = await host.createSession(cwd, 'tester')
  if (typeof sessionId !== 'string' || sessionId === '') throw bad('createSession returned no session id', 'bad-request')
  round.sessionId = sessionId
  project.testSessionId = sessionId
  const saved = await saveProject(project)
  Object.assign(project, saved)
  // Freeze the version under test into this session's context before any prompt.
  try {
    await ensureTesterNotice(host, project, round)
    const saved2 = await saveProject(project)
    Object.assign(project, saved2)
  } catch {
    // round/prompt will try again (inject, else prefix the first prompt).
  }
  return round
}

/** First time v1 exists and no round has ever opened: auto-open round 1. */
async function maybeAutoOpenRound(host, project, cwd) {
  if (project.currentVersion < 1) return null
  if (Array.isArray(project.rounds) && project.rounds.length > 0) return null
  if (currentOpenRound(project) !== null) return null
  return startRoundFor(host, project, project.currentVersion, cwd)
}

// ── report summary for the creator ──────────────────────────────────────────

function verdictMark(result) {
  if (result === 'pass') return '✓'
  if (result === 'fail') return '✗'
  return '？(判不了)'
}

/** Text sent to the creator right after an audit report lands. */
export function summarizeReportForCreator(report, previous = null) {
  const lines = []
  const prev = previous ? `（上一轮 ${previous.passed}/${previous.total}）` : ''
  lines.push(`【第 ${report.round} 轮验收报告】${report.versionLabel || `v${report.version}`} · ${report.passed}/${report.total} 通过${prev}`)
  const items = Array.isArray(report.standardItems) ? report.standardItems : []
  for (const verdict of Array.isArray(report.verdicts) ? report.verdicts : []) {
    const item = items.find((entry) => entry.id === verdict.id)
    lines.push(`${verdictMark(verdict.result)} ${verdict.id} ${item ? item.text : ''} —— ${verdict.evidence || '（无证据）'}`)
  }
  if (report.notes) lines.push(`审计员备注：${report.notes}`)
  const allPass = report.total > 0 && report.passed === report.total
  if (allPass) {
    lines.push('全部通过。请主动向用户说明结果，并问要发布还是继续打磨。')
  } else {
    lines.push('没有全过。请紧跟着主动向用户说明问题与改法（改哪里、为什么、标准要不要跟着动），并问用户要不要按这个改；这一步先不要改文件，等用户确认后再改。')
  }
  return lines.join('\n')
}

async function previousComparableReport(project, beforeRoundN, version, standardRevision) {
  const accepted = (Array.isArray(project.rounds) ? project.rounds : [])
    .filter((round) => round.status === 'accepted' && round.n < beforeRoundN)
    .sort((a, b) => b.n - a.n)
  for (const round of accepted) {
    const report = await readReport(project, reportIdOf(round))
    // The 上一轮 comparison only holds while the standard is unchanged.
    if (report && Number(report.standardRevision) === Number(standardRevision)) {
      return report
    }
  }
  return null
}

/** Keep the current version snapshot in sync after a publish-time description edit. */
async function refreshCurrentVersionSnapshot(project) {
  const latest = latestVersion(project)
  if (latest === null) return
  const skillDir = projectWorkDir(project)
  const { hashDir, snapshotDir } = await import('./skill-files.js')
  const hash = await hashDir(skillDir)
  await snapshotDir(skillDir, versionSkillDir(project, latest.n))
  project.versions = (project.versions ?? []).map((version) =>
    version.n === latest.n ? { ...version, hash } : version,
  )
}

// ── routes ──────────────────────────────────────────────────────────────────

export function makeRoutes(host) {
  if (!host || typeof host !== 'object') throw new Error('makeRoutes(host) requires a host adapter')

  const guarded = (handler) => async (req, res) => {
    try {
      if (req.method !== 'POST') return fail(res, 405, 'bad-method', `method not allowed: ${req.method}`)
      const body = await readJsonBody(req)
      await migrateDrafts()
      return await handler(body, res)
    } catch (error) {
      const code = (error && error.code) || 'internal'
      const status = STATUS_BY_CODE[code] ?? 500
      return fail(res, status, String(code), error instanceof Error ? error.message : String(error))
    }
  }

  const routes = []
  const route = (name, handler) => {
    routes.push({ kind: 'exact', path: `${PREFIX}/${name}`, handler: guarded(handler) })
  }

  // ── state ────────────────────────────────────────────────────────────────
  route('state', async (_body, res) => {
    const projects = await listProjects()
    const settings = await readSettings()
    const summaries = []
    for (const project of projects) {
      const reports = await readAllReports(project)
      const aligned = alignedReport(project, reports)
      const score = scoreView(project, aligned)
      const labels = versionLabels(project)
      summaries.push({
        id: project.id,
        skillName: project.skillName,
        displayName: project.displayName,
        description: project.description,
        status: project.status,
        currentVersion: project.currentVersion,
        currentLabel: labels[project.currentVersion] || null,
        publishedVersion: project.publishedVersion,
        rounds: project.rounds.length,
        openRound: currentOpenRound(project)?.n ?? null,
        aligned: score.aligned,
        passed: score.passed,
        total: score.total,
        updatedAt: project.updatedAt,
      })
    }
    const defaultModel = typeof host.defaultModel === 'function' ? host.defaultModel() : null
    return ok(res, { projects: summaries, currentId: settings.currentId, settings, defaultModel })
  })

  // ── project ──────────────────────────────────────────────────────────────
  route('project/create', async (body, res) => {
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : ''
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    let skillName = typeof body.skillName === 'string' ? body.skillName.trim() : ''
    if (skillName === '') {
      const slug = displayName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
      skillName = slug !== '' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : `studio-skill-${randomUUID().slice(0, 6)}`
    }
    validateSkillName(skillName)
    const project = await createProject({
      skillName,
      displayName: displayName || skillName,
      description,
      originType: 'new',
    })
    await fs.mkdir(projectWorkDir(project), { recursive: true })
    await ensureCreatorSession(host, project)
    return ok(res, { project })
  })

  route('project/import', async (body, res) => {
    const skillName = requireText(body.skillName, 'skillName', 'bad-skill-name')
    validateSkillName(skillName)
    const exists = await localSkillExists(skillName)
    if (exists) {
      const projects = await listProjects()
      if (projects.some((project) => project.skillName === skillName)) {
        throw bad(`skill already has a project: ${skillName}`, 'name-taken')
      }
      const project = await createProject({
        skillName,
        displayName: typeof body.displayName === 'string' && body.displayName.trim() !== '' ? body.displayName.trim() : skillName,
        description: typeof body.description === 'string' ? body.description : '',
        originType: 'existing',
        originalName: skillName,
        sourcePath: librarySkillDir(skillName),
      })
      // 隔离：把技能库里的已安装版本复制进项目草稿区，原版留在库里继续可用。
      await copyDir(librarySkillDir(skillName), projectWorkDir(project))
      project.publishedName = skillName
      await saveProject(project)
      await recordVersion(project, { changeNote: '从本机技能库导入', by: 'import' })
      await ensureCreatorSession(host, project)
      return ok(res, { project })
    }

    // Not in the user library: look it up in the host registry (bundled /
    // plugin skills). Those are read-only, so copy the instruction body into
    // a brand-new writable draft and leave the original untouched.
    let listed = []
    if (typeof host.listSkills === 'function') {
      try {
        listed = await host.listSkills()
      } catch {
        listed = []
      }
    }
    const found = (Array.isArray(listed) ? listed : []).find((item) => item && item.name === skillName)
    if (!found) throw bad(`skill not found in local library: ${skillName}`, 'not-found')
    const definition = typeof host.readSkill === 'function' ? await host.readSkill(skillName) : null
    if (!definition || typeof definition.content !== 'string' || definition.content.trim() === '') {
      throw bad(`read-only skill "${skillName}" has no readable body to copy`, 'readonly')
    }
    const target = typeof body.newName === 'string' && body.newName.trim() !== ''
      ? body.newName.trim()
      : `${skillName}-copy`
    validateSkillName(target)
    const description = typeof body.description === 'string' && body.description.trim() !== ''
      ? body.description.trim()
      : String(definition.description ?? found.description ?? '').trim()
    const project = await createProject({
      skillName: target,
      displayName: typeof body.displayName === 'string' && body.displayName.trim() !== '' ? body.displayName.trim() : target,
      description,
      originType: 'new',
      originalName: skillName,
    })
    await fs.mkdir(projectWorkDir(project), { recursive: true })
    const skillFile = path.join(projectWorkDir(project), 'SKILL.md')
    await writeText(skillFile, setFrontmatterField(definition.content, { name: target, description }))
    await recordVersion(project, { changeNote: `从内置 skill 复制为草稿（原：${skillName}）`, by: 'import' })
    await ensureCreatorSession(host, project)
    return ok(res, { project, copiedFrom: skillName, source: found.source ?? 'bundled' })
  })

  // 变种：原版留在技能库不动；项目改名为新名字，草稿仍在隔离区里继续做变种。
  // 发布时再选「取代原版」（用原版名字安装、原版备份进存放区）或「与原版共存」。
  route('project/variant', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.origin?.type !== 'existing') {
      throw bad('只有从已有 skill 导入的项目才能做变种', 'bad-request')
    }
    if (isVariantProject(project)) throw bad('这个项目已经是变种了', 'bad-request')
    const originalName = project.origin.originalName || project.skillName
    const newName = typeof body.newName === 'string' && body.newName.trim() !== '' ? body.newName.trim() : `${originalName}-variant`
    validateSkillName(newName)
    if (newName === originalName) throw bad('变种要用新名字，不能与原版同名', 'bad-request')
    const projects = await listProjects()
    if (projects.some((other) => other.id !== project.id && (other.skillName === newName || other.publishedName === newName))) {
      throw bad(`另一个项目已使用该名字: ${newName}`, 'name-taken')
    }
    if (await pathExists(librarySkillDir(newName))) throw bad(`skill 目录已存在: ${newName}`, 'name-taken')

    await ensureWorkDir(project)
    project.skillName = newName
    project.origin.originalName = originalName
    project.origin.variant = true
    project.origin.movedOut = false
    if (typeof body.displayName === 'string' && body.displayName.trim() !== '') {
      project.displayName = body.displayName.trim()
    }
    const saved = await saveProject(project)
    Object.assign(project, saved)

    let creatorReply = ''
    try {
      creatorReply = await promptCreator(
        host,
        project,
        `变种已建立：项目改名为 ${newName}，草稿仍在隔离区 ${projectWorkDir(project)} 里；原版 ${originalName} 继续留在本机技能库不动。请在这里继续做变种，达标标准沿用当前这套。发布时用户会选「取代原版」或「与原版共存」。`,
      )
    } catch (error) {
      creatorReply = `（通知创造者失败：${error instanceof Error ? error.message : String(error)}）`
    }
    await syncProject(project, { by: 'creator' })
    return ok(res, { project: await loadProject(project.id), creatorReply })
  })

  route('project/current', async (body, res) => {
    // id = null clears the current selection → the empty (主界面) state.
    if (body.id === null || body.id === undefined || body.id === '') {
      const settings = await writeSettings({ currentId: null })
      return ok(res, { currentId: null, settings })
    }
    const project = await loadProjectOrThrow(body.id)
    const settings = await writeSettings({ currentId: project.id })
    return ok(res, { currentId: project.id, settings })
  })

  route('project/delete', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.status === 'published') {
      throw bad('已发布的 skill 不能删除', 'cannot-delete')
    }
    let trashedTo = null
    // Drafts only ever live in the project's own dir, so the skill library is
    // never touched here. Keep the draft in the recycle area for recovery.
    const work = projectWorkDir(project)
    if (await pathExists(work)) {
      const dest = path.join(trashDir(project.id), project.skillName)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.rename(work, dest)
      trashedTo = dest
    }
    // Legacy variant (old versions shelved the original in the archive):
    // put the original back into the library so the library stays whole.
    if (project.origin?.movedOut === true) {
      const archived = originalArchivePath(project)
      const originalTarget = librarySkillDir(project.origin.originalName)
      if (archived !== null && (await pathExists(archived)) && !(await pathExists(originalTarget))) {
        await fs.mkdir(path.dirname(originalTarget), { recursive: true })
        await fs.rename(archived, originalTarget)
      }
    }
    await deleteProject(project.id)
    const settings = await readSettings()
    if (settings.currentId === project.id) await writeSettings({ currentId: null })
    return ok(res, { deleted: true, id: project.id, trashedTo })
  })

  route('project/get', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const reports = await readAllReports(project)
    const report = alignedReport(project, reports)
    // Latest accepted report even when it no longer aligns with the current
    // version / standard revision — the UI keeps showing it as a stale card.
    let lastReport = null
    const accepted = (Array.isArray(project.rounds) ? project.rounds : [])
      .filter((round) => round?.status === 'accepted' && typeof round.reportId === 'string')
      .sort((a, b) => b.n - a.n)
    for (const round of accepted) {
      const candidate = reports.get(round.reportId)
      if (candidate) {
        lastReport = candidate
        break
      }
    }
    return ok(res, {
      project,
      report,
      lastReport,
      score: scoreView(project, report),
      gate: publishGate(project, report),
      standard: readStandard(project),
      versionLabels: versionLabels(project),
    })
  })

  route('project/sync', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const version = await syncProject(project, { by: 'creator' })
    const latest = await loadProject(project.id)
    return ok(res, { project: latest, version })
  })

  // 体检中的原版防护：v1 快照就是体检前的底；隔离草稿与 v1 不一致（只可能
  // 是被试验会话动了）就报 changed，让界面提示「要不要还原」。技能库不动。
  route('project/original-status', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const applicable = project.origin?.type === 'existing'
      && !isVariantProject(project)
      && project.currentVersion === 1
    if (!applicable) return ok(res, { applicable: false, changed: false })
    const dir = projectWorkDir(project)
    if (!(await pathExists(dir))) return ok(res, { applicable: true, changed: false, missing: true })
    const { hashDir } = await import('./skill-files.js')
    const latest = latestVersion(project)
    const currentHash = await hashDir(dir)
    return ok(res, {
      applicable: true,
      changed: latest !== null && latest.hash !== currentHash,
      originalName: project.origin.originalName || project.skillName,
    })
  })

  route('project/restore-original', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const baseline = (Array.isArray(project.versions) ? project.versions : []).find((v) => v.by === 'import') || project.versions?.[0]
    if (!baseline) throw bad('没有可还原的原版快照', 'no-version')
    const version = await restoreVersionAsNew(project, baseline.n, `还原原版（体检前的底 v${baseline.n}）`)
    return ok(res, { project: await loadProject(project.id), restoredFromVersion: baseline.n, version })
  })

  // ── creator ──────────────────────────────────────────────────────────────
  route('creator/message', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const text = requireText(body.text, 'text')
    // 用户对创造者说话 = 自动循环先停手（用户优先于计划）。
    const loop = await readLoop(project)
    if (loop.state === 'running') await saveLoop(project, { ...loop, state: 'paused', reason: 'user' })
    await syncProject(project, { by: 'creator', note: '创造者对话前同步' })
    const reply = await promptCreator(host, project, text)
    await syncProject(project, { by: 'creator', note: '' })
    if (reply.trim() === '') {
      throw bad('创造者这一回合没有返回正文，请再发一次。', 'empty-reply')
    }
    // v2 projects drive their own trials; old projects keep the auto round-1.
    const round = (await isV2Project(project))
      ? null
      : await maybeAutoOpenRound(host, project, typeof body.cwd === 'string' ? body.cwd : undefined)
    const latest = await loadProject(project.id)
    return ok(res, { reply, project: latest, round })
  })

  route('creator/notify', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const text = requireText(body.text, 'text')
    const reply = await promptCreator(host, project, text)
    return ok(res, { reply })
  })

  // 中途插话：steer 进正在跑的创造者回合（不等待回复，和 DSH 会话里直接输入一样）。
  route('creator/steer', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const text = requireText(body.text, 'text')
    const loop = await readLoop(project)
    if (loop.state === 'running') await saveLoop(project, { ...loop, state: 'paused', reason: 'user' })
    const sessionId = await ensureCreatorSession(host, project)
    if (typeof host.steer !== 'function') throw bad('当前宿主不支持插话（steer）', 'bad-request')
    const out = await host.steer(sessionId, text)
    return ok(res, { accepted: out?.accepted !== false })
  })

  // 停止：取消创造者会话当前回合。
  route('creator/stop', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (typeof project.creatorSessionId !== 'string' || project.creatorSessionId === '') {
      return ok(res, { accepted: false })
    }
    // 用户叫停 → 自动循环也进入 paused_by_user（不自动 resume）。
    const loop = await readLoop(project)
    if (loop.state === 'running') await saveLoop(project, { ...loop, state: 'paused', reason: 'user' })
    if (typeof host.cancel !== 'function') throw bad('当前宿主不支持停止', 'bad-request')
    const out = await host.cancel(project.creatorSessionId)
    return ok(res, { accepted: out?.accepted !== false })
  })

  // Structured creator transcript (user / assistant / tool blocks) for the UI.
  // 回答创造者 ask_user_question 的提问（和 DSH 的问题卡片同一条链路）。
  route('creator/answer', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const callId = requireText(body.callId, 'callId')
    const answers = normalizeAnswers(body.answers)
    if (typeof project.creatorSessionId !== 'string' || project.creatorSessionId === '') throw bad('还没有创造者会话', 'no-session')
    if (typeof host.answerQuestion !== 'function') throw bad('当前宿主不支持回答问题', 'bad-request')
    const out = await host.answerQuestion(project.creatorSessionId, callId, answers)
    return ok(res, { accepted: out?.accepted !== false })
  })

  // 回答试验田会话里 ask_user_question 的提问。
  route('round/answer', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const round = currentOpenRound(project)
    if (round === null || typeof round.sessionId !== 'string' || round.sessionId === '') throw bad('没有进行中的轮次会话', 'no-session')
    const callId = requireText(body.callId, 'callId')
    const answers = normalizeAnswers(body.answers)
    if (typeof host.answerQuestion !== 'function') throw bad('当前宿主不支持回答问题', 'bad-request')
    const out = await host.answerQuestion(round.sessionId, callId, answers)
    return ok(res, { accepted: out?.accepted !== false })
  })

  route('creator/transcript', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const sessionId = project.creatorSessionId
    let blocks = []
    let live = false
    if (typeof sessionId === 'string' && sessionId !== '') {
      try {
        const events = await host.readEvents(sessionId)
        if (Array.isArray(events) && events.length > 0) {
          blocks = eventsToBlocks(events)
          live = true
        }
      } catch {
        live = false
      }
    }
    return ok(res, { blocks, live })
  })

  // ── rounds ───────────────────────────────────────────────────────────────
  route('round/start', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    await syncProject(project, { by: 'creator' })
    const open = currentOpenRound(project)
    if (open !== null) return ok(res, { round: open, project })
    if (project.currentVersion < 1) throw bad('还没有任何版本，先让创造者写出 v1', 'no-version')
    const round = await startRoundFor(host, project, project.currentVersion, typeof body.cwd === 'string' ? body.cwd : undefined)
    return ok(res, { round, project })
  })

  route('round/prompt', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const text = requireText(body.text, 'text')
    const round = currentOpenRound(project)
    if (round === null) throw bad('没有进行中的轮次', 'no-open-round')
    if (typeof round.sessionId !== 'string' || round.sessionId === '') throw bad('这一轮还没有试验会话', 'no-session')
    let payload = text
    const pending = await ensureTesterNotice(host, project, round)
    if (pending) payload = `${pending}\n\n---\n\n${text}`
    if (typeof host.send === 'function') {
      await host.send(round.sessionId, payload)
    } else {
      await host.prompt(round.sessionId, payload)
    }
    return ok(res, { ok: true, round: round.n, sessionId: round.sessionId })
  })

  route('round/transcript', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    let round = null
    if (body.round !== undefined && body.round !== null) {
      round = findRound(project, body.round)
      if (round === null) throw bad(`round not found: ${body.round}`, 'no-round')
    } else {
      round = currentOpenRound(project)
      if (round === null) {
        const all = [...(project.rounds ?? [])].sort((a, b) => b.n - a.n)
        round = all[0] ?? null
      }
      if (round === null) throw bad('还没有轮次', 'no-round')
    }
    let text = ''
    let live = false
    if (typeof round.sessionId === 'string' && round.sessionId !== '') {
      try {
        const events = await host.readEvents(round.sessionId)
        if (Array.isArray(events) && events.length > 0) {
          text = eventsToTranscript(events)
          live = true
        }
      } catch {
        live = false
      }
    }
    if (!live) {
      const snapshot = await readTranscriptSnapshot(project, round.n)
      if (snapshot !== null) text = snapshot
    }
    return ok(res, { round: round.n, live, text })
  })

  // Structured trial transcript for the UI (user / assistant / tool blocks).
  route('round/blocks', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    let round = null
    if (body.round !== undefined && body.round !== null) {
      round = findRound(project, body.round)
      if (round === null) throw bad(`round not found: ${body.round}`, 'no-round')
    } else {
      round = currentOpenRound(project)
      if (round === null) {
        const all = [...(project.rounds ?? [])].sort((a, b) => b.n - a.n)
        round = all[0] ?? null
      }
      if (round === null) throw bad('还没有轮次', 'no-round')
    }
    let blocks = []
    let live = false
    if (typeof round.sessionId === 'string' && round.sessionId !== '') {
      try {
        const events = await host.readEvents(round.sessionId)
        if (Array.isArray(events) && events.length > 0) {
          blocks = eventsToBlocks(events)
          live = true
        }
      } catch {
        live = false
      }
    }
    let text = ''
    if (!live) {
      const snapshot = await readTranscriptSnapshot(project, round.n)
      if (snapshot !== null) text = snapshot
    }
    return ok(res, { round: round.n, live, blocks, text })
  })

  route('round/accept', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const round = currentOpenRound(project)
    if (round === null) throw bad('没有进行中的轮次', 'no-open-round')
    if (project.currentVersion < 1) throw bad('还没有任何版本', 'no-version')
    await syncProject(project, { by: 'creator' })
    const standardItems = (project.standard?.items ?? []).map((item) => ({ id: item.id, text: item.text }))
    if (standardItems.length === 0) throw bad('标准为空，先让创造者写达标标准', 'no-standard')
    if (typeof round.sessionId !== 'string' || round.sessionId === '') throw bad('这一轮还没有试验会话', 'no-session')

    let events = []
    try {
      events = await host.readEvents(round.sessionId)
    } catch {
      events = []
    }
    let transcript = Array.isArray(events) && events.length > 0 ? eventsToTranscript(events) : ''
    if (transcript.trim() === '') {
      const snapshot = await readTranscriptSnapshot(project, round.n)
      if (snapshot !== null && snapshot.trim() !== '') transcript = snapshot
    }
    if (transcript.trim() === '') transcript = '（本轮没有任何可读记录：试验会话里还没有发生对话或工具调用。）'

    const transcriptPath = await writeTranscriptSnapshot(project, round.n, transcript)
    const stdFile = standardFile(project)
    const { system, prompt } = buildAuditorPrompt({
      standardItems,
      transcript,
      skillName: project.skillName,
      standardFilePath: stdFile,
    })
    const raw = await host.llmOnce({ system, prompt })
    const parsed = parseAuditorOutput(raw, standardItems)

    let notes = parsed.notes ?? ''
    if (transcriptMentionsStandard(transcript) && !/偷看|标准文件/.test(notes)) {
      notes = `审计备注：这一轮记录里出现了读取达标标准文件的行为（偷看了标准）。${notes}`.trim()
    }

    const report = {
      id: `r${round.n}`,
      round: round.n,
      version: round.version,
      versionLabel: versionLabels(project)[round.version] || '',
      standardRevision: project.standard.revision,
      standardItems,
      verdicts: parsed.verdicts,
      notes,
      passed: parsed.passed,
      total: parsed.total,
      transcriptPath,
      createdAt: nowIso(),
    }

    const previous = await previousComparableReport(project, round.n, report.version, report.standardRevision)
    await writeReportFile(project, report)
    acceptRound(project, round.n, report.id)
    const saved = await saveProject(project)
    Object.assign(project, saved)

    const summary = summarizeReportForCreator(report, previous)
    let creatorReply = ''
    try {
      creatorReply = await promptCreator(host, project, summary)
    } catch (error) {
      creatorReply = `（通知创造者失败：${error instanceof Error ? error.message : String(error)}）`
    }
    await syncProject(project, { by: 'creator', note: '' })

    const reports = await readAllReports(project)
    const aligned = alignedReport(project, reports)
    return ok(res, {
      report,
      creatorReply,
      score: scoreView(project, aligned),
      previous: previous ? { passed: previous.passed, total: previous.total, round: previous.round } : null,
      project: await loadProject(project.id),
    })
  })

  // 停止试验田当前回合。
  route('round/stop', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const round = currentOpenRound(project)
    if (round === null || typeof round.sessionId !== 'string' || round.sessionId === '') {
      return ok(res, { accepted: false })
    }
    if (typeof host.cancel !== 'function') throw bad('当前宿主不支持停止', 'bad-request')
    const out = await host.cancel(round.sessionId)
    return ok(res, { accepted: out?.accepted !== false })
  })

  route('round/reopen', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const round = currentOpenRound(project)
    if (round === null) throw bad('没有进行中的轮次', 'no-open-round')
    const voided = round.n
    voidRound(project, round.n)
    await saveProject(project)
    const next = await startRoundFor(
      host,
      project,
      round.version,
      typeof body.cwd === 'string' ? body.cwd : undefined,
    )
    return ok(res, { voided, round: next, project })
  })

  route('round/next', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    await syncProject(project, { by: 'creator' })
    const existing = currentOpenRound(project)
    if (existing !== null) return ok(res, { round: existing, created: false, project })
    if (project.currentVersion < 1) throw bad('还没有任何版本，先让创造者写出 v1', 'no-version')
    const round = await startRoundFor(host, project, project.currentVersion, typeof body.cwd === 'string' ? body.cwd : undefined)
    return ok(res, { round, created: true, project })
  })

  // 「拿这版重开试验」：把某个历史版本的文件写回技能目录（记成新版本），再开新轮。
  route('round/from-version', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const n = Number(body.version)
    const exists = (Array.isArray(project.versions) ? project.versions : []).some((v) => v.n === n)
    if (!Number.isFinite(n) || !exists) throw bad(`version not found: ${body.version}`, 'no-version')
    const open = currentOpenRound(project)
    if (open !== null) {
      voidRound(project, open.n)
      await saveProject(project)
    }
    const restored = await restoreVersionAsNew(project, n, `回退到 ${versionLabels(project)[n] || `v${n}`} 重开试验`)
    Object.assign(project, await loadProject(project.id))
    const round = await startRoundFor(host, project, project.currentVersion, typeof body.cwd === 'string' ? body.cwd : undefined)
    return ok(res, {
      round,
      restoredFromVersion: n,
      version: restored,
      project: await loadProject(project.id),
    })
  })

  // ── files ────────────────────────────────────────────────────────────────
  route('file/tree', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const files = await readTree(projectWorkDir(project))
    return ok(res, { files })
  })

  route('file/read', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const file = resolveInside(projectWorkDir(project), body.path)
    const content = await readText(file)
    const stat = await fs.stat(file)
    return ok(res, { path: body.path, content, size: stat.size })
  })

  route('file/save', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.origin?.writable === false) throw bad('这个 skill 是只读的', 'readonly')
    const rel = body.path
    const file = resolveInside(projectWorkDir(project), rel)
    const content = typeof body.content === 'string' ? body.content : ''
    const previousLatest = latestVersion(project)
    await writeText(file, content)
    const version = await recordVersion(project, { changeNote: '手动修改', by: 'manual' })
    if (version === null) {
      return ok(res, { diff: { added: 0, removed: 0, changed: 0 }, version: null, creatorReply: '' })
    }
    let diff
    if (previousLatest === null) {
      diff = await diffStat(path.join(projectDir(project.id), 'versions', '__empty__'), versionSkillDir(project, version.n))
    } else {
      diff = await diffStat(versionSkillDir(project, previousLatest.n), versionSkillDir(project, version.n))
    }
    const note = `手动改了 skill 文件：${rel}（+${diff.added} −${diff.removed} ~${diff.changed}），请查看改动并说明它与达标标准的关系、对下一轮的影响。`
    let creatorReply = ''
    try {
      creatorReply = await promptCreator(host, project, note)
      await syncProject(project, { by: 'creator' })
    } catch (error) {
      creatorReply = `（通知创造者失败：${error instanceof Error ? error.message : String(error)}）`
    }
    return ok(res, {
      diff: { added: diff.added, removed: diff.removed, changed: diff.changed, addedFiles: diff.addedFiles, removedFiles: diff.removedFiles, changedFiles: diff.changedFiles },
      version,
      creatorReply,
    })
  })

  route('file/delete', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.origin?.writable === false) throw bad('这个 skill 是只读的', 'readonly')
    const rel = body.path
    const file = resolveInside(projectWorkDir(project), rel)
    const previousLatest = latestVersion(project)
    const removed = await removeFile(file)
    const version = await recordVersion(project, { changeNote: '手动修改', by: 'manual' })
    if (version === null || !removed) {
      return ok(res, { removed, diff: { added: 0, removed: 0, changed: 0 }, version, creatorReply: '' })
    }
    const diff = previousLatest === null
      ? { added: 0, removed: 1, changed: 0, addedFiles: [], removedFiles: [rel], changedFiles: [] }
      : await diffStat(versionSkillDir(project, previousLatest.n), versionSkillDir(project, version.n))
    const note = `手动改了 skill 文件：删除 ${rel}（+${diff.added} −${diff.removed} ~${diff.changed}），请查看改动并说明它与达标标准的关系、对下一轮的影响。`
    let creatorReply = ''
    try {
      creatorReply = await promptCreator(host, project, note)
      await syncProject(project, { by: 'creator' })
    } catch (error) {
      creatorReply = `（通知创造者失败：${error instanceof Error ? error.message : String(error)}）`
    }
    return ok(res, {
      removed,
      diff: { added: diff.added, removed: diff.removed, changed: diff.changed },
      version,
      creatorReply,
    })
  })

  route('file/write', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const file = resolveInside(projectWorkDir(project), body.path)
    const content = typeof body.content === 'string' ? body.content : ''
    await writeText(file, content)
    return ok(res, { saved: true, path: body.path })
  })

  // ── inventory ────────────────────────────────────────────────────────────
  route('inventory/list', async (_body, res) => {
    let extra = []
    if (typeof host.listSkills === 'function') {
      try {
        const list = await host.listSkills()
        if (Array.isArray(list)) extra = list
      } catch {
        extra = []
      }
    }
    const skills = await listLocalSkills(extra)
    return ok(res, { skills })
  })

  // ── publish ──────────────────────────────────────────────────────────────
  // 发布是唯一会写本机技能库的地方：把隔离草稿复制到 <DSH_HOME>/skills/<name>，
  // 然后（若配置了）同步 GitHub。半成品不会出现在技能库里。
  const publishConflict = async (project, skillName) => {
    if ((await localSkillExists(skillName)) && !ownsLibraryName(project, skillName)) return true
    if (await pathExists(path.join(skillsHome(), `${skillName}.md`))) return true
    const projects = await listProjects()
    return projects.some((other) => other.id !== project.id
      && (other.skillName === skillName || other.publishedName === skillName))
  }

  /** Default description for the publish form: what the creator wrote in SKILL.md. */
  const frontmatterDescription = async (project) => {
    let meta = null
    try {
      meta = await readSkillMeta(projectWorkDir(project))
    } catch {
      meta = null
    }
    return typeof meta?.description === 'string' ? meta.description.trim() : ''
  }

  route('publish/preview', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const reports = await readAllReports(project)
    const aligned = alignedReport(project, reports)
    const gate = publishGate(project, aligned)
    const variant = isVariantProject(project)
    const requestedMode = body.mode === 'replace' || body.mode === 'coexist' ? body.mode : null
    const metaDescription = await frontmatterDescription(project)
    const skillName = requestedMode === 'replace'
      ? project.origin.originalName
      : (typeof body.skillName === 'string' && body.skillName.trim() !== '' ? body.skillName.trim() : project.skillName)
    validateSkillName(skillName)
    const description = typeof body.description === 'string' && body.description.trim() !== ''
      ? body.description.trim()
      : (metaDescription || project.description)
    const nameConflict = await publishConflict(project, skillName)
    const settings = await readSettings()
    const githubConfigured = typeof settings.github?.repoDir === 'string' && settings.github.repoDir.trim() !== ''
    return ok(res, {
      gate,
      nameConflict,
      fields: { skillName, description, displayName: project.displayName },
      version: project.currentVersion,
      versionLabel: versionLabels(project)[project.currentVersion] || null,
      status: project.status,
      publishedVersion: project.publishedVersion,
      github: {
        configured: githubConfigured,
        enabled: settings.github?.enabled === true,
        default: githubConfigured && settings.github?.enabled === true,
      },
      variant: variant
        ? { originalName: project.origin.originalName, modes: ['replace', 'coexist'] }
        : null,
    })
  })

  route('publish', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.currentVersion < 1) throw bad('还没有任何版本，先让创造者写出 v1', 'no-version')
    const variant = isVariantProject(project)
    const metaDescription = await frontmatterDescription(project)
    let targetName = typeof body.skillName === 'string' && body.skillName.trim() !== ''
      ? body.skillName.trim()
      : project.skillName
    let mode = null

    if (variant) {
      mode = body.mode
      if (mode !== 'replace' && mode !== 'coexist') {
        throw bad('变种发布要用 mode 选一项：replace（取代原版）或 coexist（与原版共存）', 'bad-request')
      }
      if (mode === 'replace') targetName = project.origin.originalName
    }

    validateSkillName(targetName)
    const description = typeof body.description === 'string' && body.description.trim() !== ''
      ? body.description.trim()
      : (metaDescription || project.description)
    if (await publishConflict(project, targetName)) {
      const taken = await localSkillExists(targetName)
      throw bad(taken ? `skill 目录已存在: ${targetName}` : `另一个项目已使用该名字: ${targetName}`, 'name-taken')
    }

    await ensureWorkDir(project)
    const work = projectWorkDir(project)
    const skillFile = path.join(work, 'SKILL.md')
    let skillText = ''
    if (await pathExists(skillFile)) skillText = await readText(skillFile, 1024 * 1024)
    else skillText = `# ${project.displayName || project.skillName}\n`
    await writeText(skillFile, setFrontmatterField(skillText, { name: targetName, description }))

    if (variant) {
      const originalName = project.origin.originalName
      const originalTarget = librarySkillDir(originalName)
      const archived = originalArchivePath(project)
      if (mode === 'replace') {
        // 备份当前已安装的原版，变种用原版名字安装（旧版的原版可能已在存放区）。
        if (await pathExists(originalTarget) && archived !== null) {
          await copyDir(originalTarget, archived)
        }
      } else if (!(await pathExists(originalTarget))) {
        // 与原版共存：旧版把原版挪去了存放区就放回来；没有就从导入快照恢复。
        if (archived !== null && (await pathExists(archived))) {
          await fs.mkdir(path.dirname(originalTarget), { recursive: true })
          await fs.rename(archived, originalTarget)
        } else {
          const baseline = (Array.isArray(project.versions) ? project.versions : [])
            .find((v) => v.by === 'import') || project.versions?.[0]
          if (baseline) await copyDir(versionSkillDir(project, baseline.n), originalTarget)
        }
      }
    }

    const prevPublished = project.publishedName
    await installToLibrary(work, targetName)

    // 改名发布：把本项目旧的已安装副本从技能库移除（变种共存时原版不算旧副本）。
    const keepPrevious = variant && prevPublished === project.origin.originalName
    const removedPrevious = prevPublished !== null && prevPublished !== targetName && !keepPrevious
      ? prevPublished
      : null
    if (removedPrevious !== null) await removeFromLibrary(removedPrevious)

    project.skillName = targetName
    project.description = description
    project.status = 'published'
    project.publishedVersion = project.currentVersion
    project.publishedName = targetName
    if (project.origin?.type === 'existing') project.origin.originalName = targetName
    if (variant) {
      project.origin.variant = false
      project.origin.movedOut = false
    }
    await refreshCurrentVersionSnapshot(project)
    const saved = await saveProject(project)
    Object.assign(project, saved)

    const settings = await readSettings()
    const wantGithub = typeof body.syncGithub === 'boolean'
      ? body.syncGithub
      : settings.github?.enabled === true
    if (removedPrevious !== null && wantGithub) {
      await syncPublished({
        settings,
        skillName: removedPrevious,
        action: 'delete',
        commitMessage: `remove ${removedPrevious} (renamed to ${targetName})`,
      })
    }
    const sync = wantGithub
      ? await syncPublished({
          settings,
          skillName: targetName,
          sourceDir: work,
          commitMessage: `publish ${targetName} ${versionLabels(project)[project.currentVersion] || `v${project.currentVersion}`}`,
        })
      : { status: 'skipped', detail: '未勾选同步到 GitHub' }
    return ok(res, { project: await loadProject(project.id), sync })
  })

  // ── models ───────────────────────────────────────────────────────────────
  route('models/list', async (_body, res) => {
    let providers = []
    if (typeof host.listProviders === 'function') {
      try {
        providers = await host.listProviders()
      } catch {
        providers = []
      }
    }
    const out = []
    for (const provider of Array.isArray(providers) ? providers : []) {
      let models = []
      if (typeof host.listModels === 'function') {
        try {
          models = await host.listModels(provider.id)
        } catch {
          models = []
        }
      }
      out.push({
        id: provider.id,
        name: provider.name || provider.id,
        models: Array.isArray(models) ? models.map((model) => ({
          id: model.id,
          name: model.name || model.id,
          description: typeof model.description === 'string' ? model.description : '',
        })) : [],
      })
    }
    const defaultModel = typeof host.defaultModel === 'function' ? host.defaultModel() : null
    return ok(res, { providers: out, defaultModel })
  })

  // ── settings ─────────────────────────────────────────────────────────────
  route('settings/get', async (_body, res) => {
    const settings = await readSettings()
    return ok(res, { settings })
  })

  route('settings/set', async (body, res) => {
    const patch = {}
    if (body.github !== undefined) {
      if (body.github === null || typeof body.github !== 'object') throw bad('github must be an object')
      const next = {}
      if (typeof body.github.repoDir === 'string') next.repoDir = body.github.repoDir.trim()
      if (typeof body.github.enabled === 'boolean') next.enabled = body.github.enabled
      patch.github = next
    }
    if (body.roles !== undefined) {
      if (body.roles === null || typeof body.roles !== 'object') throw bad('roles must be an object')
      const next = {}
      for (const role of ['creator', 'auditor', 'tester']) {
        if (!(role in body.roles)) continue
        const value = body.roles[role]
        if (value === null) {
          next[role] = null
        } else if (typeof value === 'object' && typeof value.provider === 'string' && typeof value.model === 'string') {
          next[role] = {
            provider: value.provider,
            model: value.model,
            ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort !== ''
              ? { reasoningEffort: value.reasoningEffort }
              : {}),
          }
        } else {
          throw bad(`roles.${role} must be null or { provider, model }`)
        }
      }
      patch.roles = next
    }
    const settings = await writeSettings(patch)
    return ok(res, { settings })
  })

  return routes
}

export { PREFIX as SKILL_STUDIO_PREFIX }




