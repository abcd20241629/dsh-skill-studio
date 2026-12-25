/**
 * Score alignment: pass rates and ✓/✗ only count the latest accepted report
 * when it was produced for the current version AND the current standard.
 */
import { latestAcceptedRound } from './rounds.js'

function getReport(reportsById, reportId) {
  if (reportsById === null || reportsById === undefined || reportId === null || reportId === undefined) return null
  if (reportsById instanceof Map) return reportsById.get(reportId) ?? null
  if (Array.isArray(reportsById)) return reportsById.find((report) => report?.id === reportId || report?.round === Number(reportId)) ?? null
  if (typeof reportsById === 'object') return reportsById[reportId] ?? null
  return null
}

/**
 * The latest accepted report, only when it matches the current version and
 * the current standard revision. Otherwise null.
 */
export function alignedReport(project, reportsById) {
  const round = latestAcceptedRound(project)
  if (round === null) return null
  const report = getReport(reportsById, round.reportId)
  if (report === null || typeof report !== 'object') return null
  const currentVersion = Number(project?.currentVersion ?? 0)
  const standardRevision = Number(project?.standard?.revision ?? 0)
  if (Number(report.version) !== currentVersion) return null
  if (Number(report.standardRevision) !== standardRevision) return null
  return report
}

/**
 * Build the score view for the UI: verdicts keyed by current standard item id.
 * `report` should be the aligned report (or null).
 */
export function scoreView(project, report) {
  const standard = project?.standard ?? {}
  const items = Array.isArray(standard.items) ? standard.items : []
  const verdicts = {}
  for (const item of items) verdicts[item.id] = null

  if (report === null || report === undefined) {
    return {
      aligned: false,
      passed: 0,
      total: items.length,
      verdicts,
      staleReason: '当前版本 + 当前标准下还没有验收报告',
    }
  }

  for (const verdict of Array.isArray(report.verdicts) ? report.verdicts : []) {
    if (verdict && typeof verdict.id === 'string' && Object.prototype.hasOwnProperty.call(verdicts, verdict.id)) {
      verdicts[verdict.id] = verdict.result === 'pass' || verdict.result === 'fail' || verdict.result === 'unknown'
        ? verdict.result
        : null
    }
  }
  const passed = Number.isFinite(report.passed)
    ? report.passed
    : Object.values(verdicts).filter((value) => value === 'pass').length
  const total = Number.isFinite(report.total) ? report.total : items.length
  return {
    aligned: true,
    passed,
    total,
    verdicts,
    staleReason: null,
  }
}

/**
 * Publish gate: ok only when the aligned report is all-pass.
 * `stale` means there is no aligned report for this version + standard.
 */
export function publishGate(project, report) {
  const total = Number.isFinite(report?.total) ? report.total : (Array.isArray(project?.standard?.items) ? project.standard.items.length : 0)
  const passed = Number.isFinite(report?.passed) ? report.passed : 0
  if (report === null || report === undefined) {
    return { ok: false, stale: true, message: '还没试过：当前版本 + 当前标准下还没有验收报告' }
  }
  if (total > 0 && passed === total) {
    return { ok: true, stale: false, message: '' }
  }
  return { ok: false, stale: false, message: `最近一轮未全过：${passed}/${total}` }
}
