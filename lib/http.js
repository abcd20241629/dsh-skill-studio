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
import { projectDir, projectSkillDir, trashDir } from './paths.js'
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
import { latestVersion, recordVersion, versionSkillDir } from './versions.js'
import { readStandard, standardFile, syncStandardFile } from './standard.js'
import { acceptRound, currentOpenRound, findRound, openRound, voidRound } from './rounds.js'
import { alignedReport, publishGate, scoreView } from './scoring.js'
import { eventsToTranscript } from './transcript.js'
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
  return [
    '你是 skill 创造台的「skill 创造者」。你负责为这个项目写 skill 文件并替它写达标标准。',
    `- skill 目录：${skillDir}（写 SKILL.md，frontmatter 要 name 与 description：name 必须等于 ${project.skillName}）`,
    `- 标准文件：${stdFile}（JSON: {"items":[{"id":"s1","text":"…"}]}，用「在什么情况下，应该发生什么、可通过/不可通过」的句式写；不写进 SKILL.md）`,
    '- 改完 skill 文件后不需要做别的，工位会自动记录新版本。',
    '- 不要改 skill 目录以外的文件，除了标准文件。',
  ].join('\n')
}

const CREATOR_NOTICE_MARK = '你是 skill 创造台的「skill 创造者」'

async function creatorNoticePresent(host, sessionId) {
  const events = await safeReadEvents(host, sessionId)
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const text = (Array.isArray(event?.data?.content) ? event.data.content : [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n')
    if (text.includes(CREATOR_NOTICE_MARK)) return true
  }
  return false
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
  lines.push(`【第 ${report.round} 轮验收报告】v${report.version} · ${report.passed}/${report.total} 通过${prev}`)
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
    lines.push('没有全过。请紧跟着主动向用户说明改法，并修改 skill 文件（改完工位会自动记录新版本）。')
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
      summaries.push({
        id: project.id,
        skillName: project.skillName,
        displayName: project.displayName,
        description: project.description,
        status: project.status,
        currentVersion: project.currentVersion,
        publishedVersion: project.publishedVersion,
        rounds: project.rounds.length,
        openRound: currentOpenRound(project)?.n ?? null,
        aligned: score.aligned,
        passed: score.passed,
        total: score.total,
        updatedAt: project.updatedAt,
      })
    }
    return ok(res, { projects: summaries, currentId: settings.currentId, settings })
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
    return ok(res, {
      project,
      report,
      score: scoreView(project, report),
      gate: publishGate(project, report),
      standard: readStandard(project),
    })
  })

  route('project/sync', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    const version = await syncProject(project, { by: 'creator' })
    const latest = await loadProject(project.id)
    return ok(res, { project: latest, version })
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
    if (typeof host.send === 'function') {
      await host.send(round.sessionId, text)
    } else {
      await host.prompt(round.sessionId, text)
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
    const skillName = typeof body.skillName === 'string' && body.skillName.trim() !== '' ? body.skillName.trim() : project.skillName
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
      status: project.status,
      publishedVersion: project.publishedVersion,
    })
  })

  route('publish', async (body, res) => {
    const project = await loadProjectOrThrow(body.id)
    if (project.currentVersion < 1) throw bad('还没有任何版本，先让创造者写出 v1', 'no-version')
    const targetName = typeof body.skillName === 'string' && body.skillName.trim() !== '' ? body.skillName.trim() : project.skillName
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
      commitMessage: `publish ${project.skillName} v${project.currentVersion}`,
    })
    return ok(res, { project: await loadProject(project.id), sync })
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




