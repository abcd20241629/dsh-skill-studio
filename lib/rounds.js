/**
 * Rounds: one round = one trial session in the tester sandbox.
 * States: open → accepted (a report landed) or void (reopened / abandoned).
 */
function nowIso() {
  return new Date().toISOString()
}

function roundsOf(project) {
  return Array.isArray(project?.rounds) ? project.rounds : []
}

/**
 * Open a new round for `version` on the project (mutates project.rounds).
 * The round starts with `sessionId: null`; the host fills it after creating
 * the trial session.
 */
export function openRound(project, version) {
  const list = roundsOf(project)
  const n = list.reduce((max, round) => (Number.isFinite(round?.n) && round.n > max ? round.n : max), 0) + 1
  const round = {
    n,
    version: Number.isFinite(version) ? version : 0,
    sessionId: null,
    status: 'open',
    startedAt: nowIso(),
    acceptedAt: null,
    reportId: null,
    voidedAt: null,
  }
  list.push(round)
  project.rounds = list
  return round
}

export function findRound(project, n) {
  const target = Number(n)
  return roundsOf(project).find((round) => round.n === target) ?? null
}

/** The most recent still-open round, or null. */
export function currentOpenRound(project) {
  const list = roundsOf(project).filter((round) => round?.status === 'open')
  if (list.length === 0) return null
  return list.reduce((best, round) => (round.n > best.n ? round : best))
}

/** The most recent accepted round, or null. */
export function latestAcceptedRound(project) {
  const list = roundsOf(project).filter((round) => round?.status === 'accepted' && typeof round.reportId === 'string')
  if (list.length === 0) return null
  return list.reduce((best, round) => (round.n > best.n ? round : best))
}

export function acceptRound(project, n, reportId) {
  const round = findRound(project, n)
  if (round === null) {
    throw Object.assign(new Error(`round ${n} not found`), { code: 'no-round' })
  }
  round.status = 'accepted'
  round.acceptedAt = nowIso()
  round.reportId = typeof reportId === 'string' && reportId !== '' ? reportId : `r${round.n}`
  return round
}

export function voidRound(project, n) {
  const round = findRound(project, n)
  if (round === null) {
    throw Object.assign(new Error(`round ${n} not found`), { code: 'no-round' })
  }
  round.status = 'void'
  round.voidedAt = nowIso()
  return round
}
