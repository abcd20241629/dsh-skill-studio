/**
 * Trials (实验田): one tester session frozen at a skill version.
 *
 * Stored at `<projectDir>/trials/<n>/trial.json`:
 *   { n, version, sessionId, status:'open'|'closed', openedAt, closedAt,
 *     noticeInjected, cases:[{ caseId, startedSeq, lastSeq, scoreId, status }] }
 *
 * A trial can host several test cases (multi-turn conversation spans).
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
  const cases = Array.isArray(doc?.cases)
    ? doc.cases
        .filter((c) => c && typeof c.caseId === 'string' && c.caseId !== '')
        .map((c) => ({
          caseId: c.caseId,
          startedSeq: Number.isFinite(c.startedSeq) ? c.startedSeq : null,
          lastSeq: Number.isFinite(c.lastSeq) ? c.lastSeq : null,
          scoreId: typeof c.scoreId === 'string' ? c.scoreId : null,
          status: typeof c.status === 'string' ? c.status : 'running',
        }))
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

export function findCase(trial, caseId) {
  return (trial.cases ?? []).find((c) => c.caseId === caseId) ?? null
}

/** Insert or update a case record on the in-memory trial. */
export function upsertCase(trial, caseId, patch = {}) {
  let entry = findCase(trial, caseId)
  if (entry === null) {
    entry = { caseId, startedSeq: null, lastSeq: null, scoreId: null, status: 'running' }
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
