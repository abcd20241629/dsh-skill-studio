/**
 * Trials (实验田): one tester session frozen at a skill version.
 *
 * Stored at `<projectDir>/trials/<n>/trial.json`:
 *   { n, version, sessionId, status:'open'|'closed', openedAt, closedAt,
 *     noticeInjected, cases:[{ caseId, attempt, startedSeq, lastSeq, anchorSeq, scoreId, status }] }
 *
 * A trial can host several test cases (multi-turn conversation spans), and a
 * case can be run several times (`attempt` 1, 2, ...). Each attempt ends in at
 * most one score, which records the seq of the last assistant output it judged
 * (`anchorSeq`) so the UI can place the score card right below that output.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { projectDir } from './paths.js'
import { readJsonFile, writeJsonFile } from './project-store.js'

function nowIso() {
  return new Date().toISOString()
}

export function trialsDir(project) {
  return path.join(projectDir(project.id), 'trials')
}

export function trialDir(project, n) {
  return path.join(trialsDir(project), String(n))
}

function trialFile(project, n) {
  return path.join(trialDir(project, n), 'trial.json')
}

function normalizeTrial(doc) {
  const n = Number(doc?.n)
  const seenAttempts = new Map()
  const cases = Array.isArray(doc?.cases)
    ? doc.cases
        .filter((c) => c && typeof c.caseId === 'string' && c.caseId !== '')
        .map((c) => {
          const previous = seenAttempts.get(c.caseId) ?? 0
          const attempt = Number.isFinite(c.attempt) && c.attempt > 0 ? c.attempt : previous + 1
          seenAttempts.set(c.caseId, Math.max(previous, attempt))
          return {
            caseId: c.caseId,
            attempt,
            startedSeq: Number.isFinite(c.startedSeq) ? c.startedSeq : null,
            lastSeq: Number.isFinite(c.lastSeq) ? c.lastSeq : null,
            anchorSeq: Number.isFinite(c.anchorSeq) ? c.anchorSeq : null,
            scoreId: typeof c.scoreId === 'string' ? c.scoreId : null,
            status: typeof c.status === 'string' ? c.status : 'running',
          }
        })
    : []
  return {
    n: Number.isFinite(n) ? n : 0,
    version: Number.isFinite(doc?.version) ? doc.version : 0,
    sessionId: typeof doc?.sessionId === 'string' && doc.sessionId !== '' ? doc.sessionId : null,
    status: doc?.status === 'closed' ? 'closed' : 'open',
    openedAt: doc?.openedAt ?? nowIso(),
    closedAt: doc?.closedAt ?? null,
    noticeInjected: doc?.noticeInjected === true,
    cases,
  }
}

export async function listTrials(project) {
  let names = []
  try {
    names = await fs.readdir(trialsDir(project))
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const doc = await readJsonFile(path.join(trialsDir(project), name, 'trial.json'))
      if (doc && typeof doc === 'object') out.push(normalizeTrial(doc))
    } catch {
      // A broken trial file must not hide the rest.
    }
  }
  out.sort((a, b) => a.n - b.n)
  return out
}

export async function loadTrial(project, n) {
  const target = Number(n)
  if (!Number.isFinite(target)) return null
  try {
    const doc = await readJsonFile(trialFile(project, target))
    if (!doc || typeof doc !== 'object') return null
    return normalizeTrial(doc)
  } catch {
    return null
  }
}

export async function saveTrial(project, trial) {
  const normalized = normalizeTrial(trial)
  await writeJsonFile(trialFile(project, normalized.n), normalized)
  return normalized
}

/** The highest-numbered open trial, or null. */
export async function currentOpenTrial(project) {
  const open = (await listTrials(project)).filter((t) => t.status === 'open')
  if (open.length === 0) return null
  return open.reduce((best, t) => (t.n > best.n ? t : best))
}

/** Open a new trial record (no tester session yet). */
export async function createTrial(project, { version }) {
  const all = await listTrials(project)
  const n = all.reduce((max, t) => (t.n > max ? t.n : max), 0) + 1
  const trial = normalizeTrial({
    n,
    version,
    sessionId: null,
    status: 'open',
    openedAt: nowIso(),
    closedAt: null,
    noticeInjected: false,
    cases: [],
  })
  await saveTrial(project, trial)
  return trial
}

export async function closeTrial(project, n) {
  const trial = await loadTrial(project, n)
  if (trial === null) return null
  if (trial.status !== 'closed') {
    trial.status = 'closed'
    trial.closedAt = nowIso()
    await saveTrial(project, trial)
  }
  return trial
}

/** Latest attempt of a case (one case may have many attempts in a trial). */
export function findCase(trial, caseId) {
  const list = Array.isArray(trial?.cases) ? trial.cases : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].caseId === caseId) return list[i]
  }
  return null
}

/** Next attempt number for a case in this trial. */
export function nextAttempt(trial, caseId) {
  let max = 0
  for (const c of trial?.cases ?? []) {
    if (c.caseId === caseId) max = Math.max(max, Number(c.attempt) || 0)
  }
  return max + 1
}

/**
 * Start a run of a case. While an attempt is still `running`, further sends
 * continue the same attempt (multi-turn flow). After it is scored, the next
 * send starts a new attempt (single-turn case tested again).
 */
export function startCaseAttempt(trial, caseId, startedSeq = null) {
  const latest = findCase(trial, caseId)
  if (latest !== null && latest.status === 'running') return latest
  const entry = {
    caseId,
    attempt: nextAttempt(trial, caseId),
    startedSeq: Number.isFinite(startedSeq) ? startedSeq : null,
    lastSeq: null,
    anchorSeq: null,
    scoreId: null,
    status: 'running',
  }
  trial.cases = [...(trial.cases ?? []), entry]
  return entry
}

/** Insert or update a case record on the in-memory trial. */
export function upsertCase(trial, caseId, patch = {}) {
  let entry = findCase(trial, caseId)
  if (entry === null) {
    entry = {
      caseId,
      attempt: nextAttempt(trial, caseId),
      startedSeq: null,
      lastSeq: null,
      anchorSeq: null,
      scoreId: null,
      status: 'running',
    }
    trial.cases = [...(trial.cases ?? []), entry]
  }
  Object.assign(entry, patch)
  return entry
}

/** Latest trial (open preferred, else highest n), or null. */
export async function latestTrial(project) {
  const open = await currentOpenTrial(project)
  if (open !== null) return open
  const all = await listTrials(project)
  return all.length > 0 ? all[all.length - 1] : null
}
