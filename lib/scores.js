/**
 * Case scores (交卷): the auditor's agent-checkpoint verdicts plus the user's
 * manual human-checkpoint verdicts (with reasons).
 *
 * Stored at `<projectDir>/scores/<id>.json`. A score is bound to a trial, a
 * case id, the trial's version and the standard revision at submit time.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { projectDir } from './paths.js'
import { readJsonFile, writeJsonFile } from './project-store.js'

export function scoresDir(project) {
  return path.join(projectDir(project.id), 'scores')
}

function normalizeVerdict(v) {
  return {
    id: String(v?.id ?? ''),
    result: v?.result === 'pass' || v?.result === 'fail' || v?.result === 'unknown' ? v.result : 'unknown',
    evidence: typeof v?.evidence === 'string' ? v.evidence : '',
  }
}

function normalizeHumanVerdict(v) {
  return {
    id: String(v?.id ?? ''),
    result: v?.result === 'pass' ? 'pass' : v?.result === 'fail' ? 'fail' : 'unknown',
    note: typeof v?.note === 'string' ? v.note : '',
    at: v?.at ?? null,
  }
}

function normalizeScore(doc) {
  return {
    id: String(doc?.id ?? ''),
    trial: Number.isFinite(doc?.trial) ? doc.trial : 0,
    caseId: String(doc?.caseId ?? ''),
    // Which run of the case this score judged, and the exact seq window of
    // that run. `anchorSeq` is the seq of the assistant output the card must
    // sit under; `toSeq` is the last event included (may be a turn/end after it).
    attempt: Number.isFinite(doc?.attempt) && doc.attempt > 0 ? doc.attempt : null,
    fromSeq: Number.isFinite(doc?.fromSeq) ? doc.fromSeq : null,
    toSeq: Number.isFinite(doc?.toSeq) ? doc.toSeq : (Number.isFinite(doc?.lastSeq) ? doc.lastSeq : null),
    anchorSeq: Number.isFinite(doc?.anchorSeq) ? doc.anchorSeq : null,
    version: Number.isFinite(doc?.version) ? doc.version : 0,
    versionLabel: typeof doc?.versionLabel === 'string' ? doc.versionLabel : '',
    standardRevision: Number.isFinite(doc?.standardRevision) ? doc.standardRevision : 0,
    agentVerdicts: Array.isArray(doc?.agentVerdicts) ? doc.agentVerdicts.map(normalizeVerdict) : [],
    humanVerdicts: Array.isArray(doc?.humanVerdicts) ? doc.humanVerdicts.map(normalizeHumanVerdict) : [],
    pendingHuman: Array.isArray(doc?.pendingHuman) ? doc.pendingHuman.filter((x) => typeof x === 'string') : [],
    notes: typeof doc?.notes === 'string' ? doc.notes : '',
    passed: Number.isFinite(doc?.passed) ? doc.passed : 0,
    total: Number.isFinite(doc?.total) ? doc.total : 0,
    transcriptPath: typeof doc?.transcriptPath === 'string' ? doc.transcriptPath : '',
    createdAt: doc?.createdAt ?? null,
    humanSubmittedAt: doc?.humanSubmittedAt ?? null,
  }
}

export async function listScores(project) {
  let names = []
  try {
    names = await fs.readdir(scoresDir(project))
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const doc = await readJsonFile(path.join(scoresDir(project), name))
      if (doc && typeof doc === 'object') out.push(normalizeScore(doc))
    } catch {
      // ignore broken score files
    }
  }
  out.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
  return out
}

export async function loadScore(project, id) {
  if (typeof id !== 'string' || id === '') return null
  try {
    const doc = await readJsonFile(path.join(scoresDir(project), `${id}.json`))
    return doc && typeof doc === 'object' ? normalizeScore(doc) : null
  } catch {
    return null
  }
}

export async function saveScore(project, score) {
  const normalized = normalizeScore(score)
  await writeJsonFile(path.join(scoresDir(project), `${normalized.id}.json`), normalized)
  return normalized
}

/** Scores of one trial, oldest first. */
export async function scoresOfTrial(project, trialN) {
  return (await listScores(project)).filter((s) => s.trial === Number(trialN))
}

/** Latest score for every case in a trial (in first-seen order). */
export async function latestScorePerCase(project, trialN) {
  const all = await scoresOfTrial(project, trialN)
  const map = new Map()
  for (const s of all) map.set(s.caseId, s)
  return [...map.values()]
}

export function humanPending(score) {
  return Array.isArray(score?.pendingHuman) && score.pendingHuman.length > 0
}

/** Every agent checkpoint passed and every human checkpoint passed (nothing pending). */
export function scoreAllPass(score) {
  if (!score) return false
  if (humanPending(score)) return false
  const agentOk = score.agentVerdicts.length > 0 && score.agentVerdicts.every((v) => v.result === 'pass')
  const humanOk = score.humanVerdicts.every((v) => v.result === 'pass')
  return agentOk && humanOk
}

/** True when the score still matches the project's current version + standard. */
export function scoreAligned(project, score) {
  if (!score) return false
  return Number(score.version) === Number(project.currentVersion)
    && Number(score.standardRevision) === Number(project.standard?.revision ?? 0)
}
