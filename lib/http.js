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
import { archiveDir, projectDir, projectSkillDir, studioHome, trashDir } from './paths.js'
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
  diffStat,
  ensureSkillDir,
  readText,
  readTree,
  removeFile,
  resolveInside,
  setFrontmatterField,
  validateSkillName,
  writeText,
} from './skill-files.js'
import { latestVersion, recordVersion, restoreVersionAsNew, versionLabels, versionSkillDir } from './versions.js'
import { readStandard, standardFile, syncStandardFile } from './standard.js'
import { acceptRound, currentOpenRound, findRound, openRound, voidRound } from './rounds.js'
import { alignedReport, publishGate, scoreView } from './scoring.js'
import { eventsToBlocks, eventsToTranscript } from './transcript.js'
import { buildAuditorPrompt, parseAuditorOutput, transcriptMentionsStandard } from './audit.js'
import { listLocalSkills, localSkillExists } from './inventory.js'
import { syncPublished } from './github.js'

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
    && project.origin?.movedOut === true
    && typeof project.origin?.originalName === 'string'
    && project.origin.originalName !== ''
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

/** The fixed system prompt injected into every creator session. */
export function creatorNotice(project) {
  const skillDir = projectSkillDir(project.skillName)
  const stdFile = standardFile(project)
  const projectMemory = path.join(projectDir(project.id), 'memory.md')
  const globalMemory = path.join(studioHome(), 'memory.md')
  return [
    '你是 skill 创造台的「skill 创造者」（创造者须知 v3）。你负责为这个项目写 skill 文件并替它写达标标准。',
    '',
    '## 提问方式',
    '- 要问用户问题，直接用普通回复文字问（可以用编号列出问题与选项），不要调用 ask_user_question 工具——那个工具在本工位里等不到回答，会把整个回合卡死。',
    '',
    '## 工作方式：先问清，再动手（必须遵守）',
    '1. 第一次开工先对齐意图，至少问清三件事：(a) 这个 skill 是干什么的；(b) 用户希望在什么请求下 agent 加载它（触发场景，最好请用户举一两个真实例句）；(c) 怎样算做得好，或者用户希望 agent 加载这个 skill 后产出什么效果才算满意。',
    '2. 一次问清：把问题合并成一轮（不超过 3–4 个问题），给示例帮用户回答，别挤牙膏式一个一个问题问。',
    '3. 用户答完后，用不超过 6 行复述「用途 / 触发 / 验收」，再给出拟好的达标标准草案，请用户确认。',
    '4. 只有用户明确确认（“可以 / 开始写 / 就这么办”）之后，才写 SKILL.md 与标准文件；确认前不要写文件。',
    '5. 迭代阶段：收到验收报告后，先说明问题在哪、准备怎么改、标准要不要跟着动，然后问用户要不要按这个改。这一步不要改文件，等用户点头后再改。',
    '6. 变种模式：同样先问清想往哪个方向改、要保留什么，给出改动方案，确认后才动手。',
    '7. 只有用户明确说「改吧 / 直接改 / 按你说的改」时才改文件。',
    '',
    '## 记忆',
    `- 项目记忆：${projectMemory}（开工先读；每次验收后或重要决定后，把值得记住的经验写进去：什么有效、什么无效、用户偏好，3–6 条短要点）`,
    `- 全局经验：${globalMemory}（开工先读；跨项目、值得复用的经验写这里）`,
    '记忆写短要点，不要把整段聊天记录贴进去。',
    '',
    '## 文件',
    `- skill 目录：${skillDir}（写 SKILL.md，frontmatter 要 name 与 description：name 必须等于 ${project.skillName}）`,
    `- 标准文件：${stdFile}（JSON: {"items":[{"id":"s1","text":"…"}]}，用「在什么情况下，应该发生什么、可通过/不可通过」的句式写；不写进 SKILL.md）`,
    '- 改完 skill 文件后不需要做别的，工位会自动记录新版本。',
    '- 不要改 skill 目录以外的文件，除了标准文件与上面两个记忆文件。',
  ].join('\n')
}

const CREATOR_NOTICE_MARK = '你是 skill 创造台的「skill 创造者」'
const CREATOR_NOTICE_VERSION = '创造者须知 v3'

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
async function ensureTesterNotice(host, project, round) {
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

async function ensureCreatorSession(host, project) {
  if (typeof project.creatorSessionId === 'string' && project.creatorSessionId !== '') return project.creatorSessionId
  const sessionId = await host.createSession(projectSkillDir(project.skillName), 'creator')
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
async function promptCreator(host, project, text) {
  const sessionId = await ensureCreatorSession(host, project)
  let payload = text
  let noticeOk = false
  if (typeof host.inject === 'function' && !(await creatorNoticePresent(host, sessionId))) {
    noticeOk = (await host.inject(sessionId, creatorNotice(project))) !== false
  }
  if (!noticeOk && !(await creatorNoticePresent(host, sessionId))) {
    payload = `${creatorNotice(project)}\n\n---\n\n${text}`
  }
  const reply = await host.prompt(sessionId, payload)
  return typeof reply === 'string' ? reply : String(reply ?? '')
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
async function syncProject(project, { by = 'creator', note = '' } = {}) {
  await syncStandardFile(project)
  // An empty draft directory (no SKILL.md yet) is not a version: v1 is the
  // first real content the creator writes.
  const skillDir = projectSkillDir(project.skillName)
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
  const skillDir = projectSkillDir(project.skillName)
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
    await ensureSkillDir(skillName)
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
        sourcePath: projectSkillDir(skillName),
      })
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
    await ensureSkillDir(target)
    const skillFile = path.join(projectSkillDir(target), 'SKILL.md')
    await writeText(skillFile, setFrontmatterField(definition.content, { name: target, description }))
    await recordVersion(project, { changeNote: `从内置 skill 复制为草稿（原：${skillName}）`, by: 'import' })
    await ensureCreatorSession(host, project)
    return ok(res, { project, copiedFrom: skillName, source: found.source ?? 'bundled' })
  })

  // 变种：原版挪出技能库存进旧版存放区，变种用新名字进技能库开始迭代。
  route('project/variant', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.origin?.type !== 'existing') {
      throw bad('只有从已有 skill 导入的项目才能做变种', 'bad-request')
    }
    if (isVariantProject(project)) throw bad('这个项目已经是变种了', 'bad-request')
    const originalName = project.origin.originalName || project.skillName
    const originalDir = projectSkillDir(originalName)
    if (!(await pathExists(originalDir))) throw bad(`原版 skill 目录不存在: ${originalName}`, 'not-found')
    const newName = typeof body.newName === 'string' && body.newName.trim() !== '' ? body.newName.trim() : `${originalName}-variant`
    validateSkillName(newName)
    if (newName === originalName) throw bad('变种要用新名字，不能与原版同名', 'bad-request')
    if (await pathExists(projectSkillDir(newName))) throw bad(`skill 目录已存在: ${newName}`, 'name-taken')
    const projects = await listProjects()
    if (projects.some((other) => other.id !== project.id && other.skillName === newName)) {
      throw bad(`另一个项目已使用该名字: ${newName}`, 'name-taken')
    }
    const archived = path.join(archiveDir(project.id), originalName)
    if (await pathExists(archived)) throw bad(`旧版存放区已有同名备份: ${archived}`, 'name-taken')

    // Move the original out of the library first, then put a copy of the
    // current version snapshot in the library under the new name.
    await fs.mkdir(path.dirname(archived), { recursive: true })
    await fs.rename(originalDir, archived)
    const sourceVersion = latestVersion(project)
    if (sourceVersion === null) throw bad('没有可用的版本快照', 'no-version')
    const { copyDir } = await import('./skill-files.js')
    await copyDir(versionSkillDir(project, sourceVersion.n), projectSkillDir(newName))
    project.skillName = newName
    project.origin.movedOut = true
    project.origin.originalName = originalName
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
        `变种已建立：变种的新 skill 目录是 ${projectSkillDir(newName)}；原版 ${originalName} 已挪出技能库，备份在 ${archived}。请继续在这个新目录里做变种，达标标准沿用当前这套。`,
      )
    } catch (error) {
      creatorReply = `（通知创造者失败：${error instanceof Error ? error.message : String(error)}）`
    }
    await syncProject(project, { by: 'creator' })
    return ok(res, { project: await loadProject(project.id), archivedTo: archived, creatorReply })
  })

  route('project/current', async (body, res) => {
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
    // A draft this studio created lives directly in the real skill library.
    // Deleting it must take that directory out of the library too, or the
    // orphan would pollute every session and block recreating the same name.
    if (project.origin?.type === 'new') {
      const skillDir = projectSkillDir(project.skillName)
      if (await pathExists(skillDir)) {
        const dest = path.join(trashDir(project.id), project.skillName)
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.rename(skillDir, dest)
        trashedTo = dest
      }
    } else if (isVariantProject(project)) {
      // Deleting a variant draft: the variant goes to the trash and the
      // original moves back from the archive so the library stays whole.
      const variantDir = projectSkillDir(project.skillName)
      if (await pathExists(variantDir)) {
        const dest = path.join(trashDir(project.id), project.skillName)
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.rename(variantDir, dest)
        trashedTo = dest
      }
      const archived = originalArchivePath(project)
      const originalTarget = projectSkillDir(project.origin.originalName)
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

  // 体检中的原版防护：v1 快照就是体检前的底；当前文件与 v1 不一致（只可能
  // 是被试验会话动了）就报 changed，让界面提示「要不要还原」。
  route('project/original-status', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const applicable = project.origin?.type === 'existing'
      && project.origin?.movedOut !== true
      && project.currentVersion === 1
    if (!applicable) return ok(res, { applicable: false, changed: false })
    const dir = projectSkillDir(project.skillName)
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
    await syncProject(project, { by: 'creator', note: '创造者对话前同步' })
    const reply = await promptCreator(host, project, text)
    await syncProject(project, { by: 'creator', note: '' })
    const round = await maybeAutoOpenRound(host, project, typeof body.cwd === 'string' ? body.cwd : undefined)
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
    const files = await readTree(projectSkillDir(project.skillName))
    return ok(res, { files })
  })

  route('file/read', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const file = resolveInside(projectSkillDir(project.skillName), body.path)
    const content = await readText(file)
    const stat = await fs.stat(file)
    return ok(res, { path: body.path, content, size: stat.size })
  })

  route('file/save', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.origin?.writable === false) throw bad('这个 skill 是只读的', 'readonly')
    const rel = body.path
    const file = resolveInside(projectSkillDir(project.skillName), rel)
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
    const file = resolveInside(projectSkillDir(project.skillName), rel)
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
    const file = resolveInside(projectSkillDir(project.skillName), body.path)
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
  route('publish/preview', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const reports = await readAllReports(project)
    const aligned = alignedReport(project, reports)
    const gate = publishGate(project, aligned)
    const variant = isVariantProject(project)
    const requestedMode = body.mode === 'replace' || body.mode === 'coexist' ? body.mode : null
    const skillName = requestedMode === 'replace'
      ? project.origin.originalName
      : (typeof body.skillName === 'string' && body.skillName.trim() !== '' ? body.skillName.trim() : project.skillName)
    validateSkillName(skillName)
    const description = typeof body.description === 'string' ? body.description : project.description
    let nameConflict = false
    if (skillName !== project.skillName) {
      if (await localSkillExists(skillName)) nameConflict = true
      const projects = await listProjects()
      if (projects.some((other) => other.id !== project.id && other.skillName === skillName)) nameConflict = true
    }
    return ok(res, {
      gate,
      nameConflict,
      fields: { skillName, description, displayName: project.displayName },
      version: project.currentVersion,
      versionLabel: versionLabels(project)[project.currentVersion] || null,
      status: project.status,
      publishedVersion: project.publishedVersion,
      variant: variant
        ? { originalName: project.origin.originalName, modes: ['replace', 'coexist'] }
        : null,
    })
  })

  route('publish', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.currentVersion < 1) throw bad('还没有任何版本，先让创造者写出 v1', 'no-version')
    const variant = isVariantProject(project)
    let targetName = typeof body.skillName === 'string' && body.skillName.trim() !== '' ? body.skillName.trim() : project.skillName

    if (variant) {
      const mode = body.mode
      if (mode !== 'replace' && mode !== 'coexist') {
        throw bad('变种发布要用 mode 选一项：replace（取代原版）或 coexist（与原版共存）', 'bad-request')
      }
      if (mode === 'replace') {
        // 变种接管原版的名字；原版留在旧版存放区。
        targetName = project.origin.originalName
      } else {
        // 与原版共存：原版从存放区挪回技能库，变种保留自己的新名字。
        const archived = originalArchivePath(project)
        if (archived === null || !(await pathExists(archived))) throw bad('找不到原版备份，无法还原', 'not-found')
        const originalTarget = projectSkillDir(project.origin.originalName)
        if (await pathExists(originalTarget)) throw bad(`原版名字已被占用: ${project.origin.originalName}`, 'name-taken')
        await fs.mkdir(path.dirname(originalTarget), { recursive: true })
        await fs.rename(archived, originalTarget)
        project.origin.movedOut = false
      }
    }

    validateSkillName(targetName)
    const description = typeof body.description === 'string' ? body.description.trim() : project.description

    if (targetName !== project.skillName) {
      if (await localSkillExists(targetName)) throw bad(`skill 目录已存在: ${targetName}`, 'name-taken')
      const projects = await listProjects()
      if (projects.some((other) => other.id !== project.id && other.skillName === targetName)) {
        throw bad(`另一个项目已使用该名字: ${targetName}`, 'name-taken')
      }
      const from = projectSkillDir(project.skillName)
      const to = projectSkillDir(targetName)
      if (!(await pathExists(from))) throw bad(`skill 目录不存在: ${from}`, 'not-found')
      await fs.rename(from, to)
      project.skillName = targetName
    }

    const skillDir = projectSkillDir(project.skillName)
    const skillFile = path.join(skillDir, 'SKILL.md')
    let skillText = ''
    if (await pathExists(skillFile)) skillText = await readText(skillFile, 1024 * 1024)
    else skillText = `# ${project.displayName || project.skillName}\n`
    const nextText = setFrontmatterField(skillText, { name: project.skillName, description })
    await writeText(skillFile, nextText)
    project.description = description
    project.status = 'published'
    project.publishedVersion = project.currentVersion
    await refreshCurrentVersionSnapshot(project)
    const saved = await saveProject(project)
    Object.assign(project, saved)

    const settings = await readSettings()
    const sync = await syncPublished({
      settings,
      skillName: project.skillName,
      sourceDir: skillDir,
      commitMessage: `publish ${project.skillName} ${versionLabels(project)[project.currentVersion] || `v${project.currentVersion}`}`,
    })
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




