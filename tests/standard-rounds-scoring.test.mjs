import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-std-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const store = await import('../lib/project-store.js')
const standard = await import('../lib/standard.js')
const rounds = await import('../lib/rounds.js')
const scoring = await import('../lib/scoring.js')

test('syncStandardFile: missing → no-op, first write bumps revision, same content no bump', async () => {
  const project = await store.createProject({ skillName: 'std-demo', displayName: 'Std' })
  const initial = standard.readStandard(project)
  assert.equal(initial.revision, 0)
  assert.deepEqual(initial.items, [])

  // nothing written yet
  let res = await standard.syncStandardFile(project)
  assert.deepEqual(res, { changed: false, revision: 0 })

  // creator writes standard.json (ids normalized)
  await fs.writeFile(
    standard.standardFile(project),
    JSON.stringify({ items: [{ id: 's1', text: '第一条' }, { text: '第二条' }] }),
  )
  res = await standard.syncStandardFile(project)
  assert.equal(res.changed, true)
  assert.equal(res.revision, 1)
  assert.deepEqual(project.standard.items, [
    { id: 's1', text: '第一条' },
    { id: 's2', text: '第二条' },
  ])
  assert.equal(project.standard.history.length, 1)

  // no change → no bump
  res = await standard.syncStandardFile(project)
  assert.equal(res.changed, false)
  assert.equal(res.revision, 1)

  // change text → bump, history appended
  await fs.writeFile(standard.standardFile(project), JSON.stringify({ items: [{ id: 's1', text: '第一条改' }, { id: 's2', text: '第二条' }] }))
  res = await standard.syncStandardFile(project)
  assert.equal(res.changed, true)
  assert.equal(res.revision, 2)
  assert.equal(project.standard.history.length, 2)

  // persisted on disk
  const reloaded = await store.loadProject(project.id)
  assert.equal(reloaded.standard.revision, 2)
  assert.equal(reloaded.standard.items[0].text, '第一条改')
})

test('writeStandardFromItems bumps revision and writes standard.json', async () => {
  const project = await store.createProject({ skillName: 'std-write', displayName: 'W' })
  const first = await standard.writeStandardFromItems(project, [{ id: 'a', text: '甲' }])
  assert.equal(first.changed, true)
  assert.equal(first.revision, 1)
  const file = JSON.parse(await fs.readFile(standard.standardFile(project), 'utf8'))
  assert.deepEqual(file.items, [{ id: 'a', text: '甲' }])
  const again = await standard.writeStandardFromItems(project, [{ id: 'a', text: '甲' }])
  assert.equal(again.changed, false)
  assert.equal(again.revision, 1)
})

test('rounds: open / accept / void transitions', async () => {
  const project = await store.createProject({ skillName: 'round-demo', displayName: 'R' })
  assert.equal(rounds.currentOpenRound(project), null)

  const r1 = rounds.openRound(project, 1)
  assert.equal(r1.n, 1)
  assert.equal(r1.status, 'open')
  assert.equal(r1.version, 1)
  assert.equal(rounds.currentOpenRound(project).n, 1)

  rounds.voidRound(project, 1)
  assert.equal(rounds.findRound(project, 1).status, 'void')
  assert.equal(rounds.currentOpenRound(project), null)

  const r2 = rounds.openRound(project, 1)
  assert.equal(r2.n, 2)
  rounds.acceptRound(project, 2, 'r2')
  assert.equal(rounds.findRound(project, 2).status, 'accepted')
  assert.equal(rounds.findRound(project, 2).reportId, 'r2')
  assert.equal(rounds.currentOpenRound(project), null)
  assert.throws(() => rounds.acceptRound(project, 99, 'x'), (e) => e.code === 'no-round')
})

test('score alignment: version change or standard change invalidates old report', async () => {
  const project = await store.createProject({ skillName: 'score-demo', displayName: 'S' })
  project.currentVersion = 1
  await standard.writeStandardFromItems(project, [{ id: 's1', text: 'A' }, { id: 's2', text: 'B' }])
  const round = rounds.openRound(project, 1)
  rounds.acceptRound(project, round.n, `r${round.n}`)
  const report = {
    round: 1,
    version: 1,
    standardRevision: 1,
    standardItems: [{ id: 's1', text: 'A' }, { id: 's2', text: 'B' }],
    verdicts: [
      { id: 's1', result: 'pass', evidence: 'ok' },
      { id: 's2', result: 'fail', evidence: 'no' },
    ],
    passed: 1,
    total: 2,
  }
  const reports = new Map([[round.reportId, report]])

  assert.equal(scoring.alignedReport(project, reports), report)
  const view = scoring.scoreView(project, report)
  assert.deepEqual(view.verdicts, { s1: 'pass', s2: 'fail' })
  assert.equal(view.passed, 1)
  assert.equal(view.total, 2)
  assert.equal(view.aligned, true)

  const gate = scoring.publishGate(project, report)
  assert.equal(gate.ok, false)
  assert.equal(gate.stale, false)
  assert.match(gate.message, /1\/2/)

  // version bump invalidates
  project.currentVersion = 2
  assert.equal(scoring.alignedReport(project, reports), null)
  const staleView = scoring.scoreView(project, null)
  assert.equal(staleView.aligned, false)
  assert.deepEqual(staleView.verdicts, { s1: null, s2: null })
  assert.equal(scoring.publishGate(project, null).stale, true)

  // back to current version, but standard changes → invalid
  project.currentVersion = 1
  assert.equal(scoring.alignedReport(project, reports), report)
  await standard.writeStandardFromItems(project, [{ id: 's1', text: 'A' }, { id: 's2', text: 'B' }, { id: 's3', text: 'C' }])
  assert.equal(scoring.alignedReport(project, reports), null)

  // all-pass aligned report → gate ok
  const allPass = { ...report, passed: 2, total: 2 }
  const projects = await store.loadProject(project.id)
  void projects
  project.currentVersion = 1
  report.standardRevision = project.standard.revision
  report.verdicts = [
    { id: 's1', result: 'pass', evidence: 'ok' },
    { id: 's2', result: 'pass', evidence: 'ok' },
    { id: 's3', result: 'pass', evidence: 'ok' },
  ]
  report.passed = 3
  report.total = 3
  const okGate = scoring.publishGate(project, allPass)
  assert.equal(okGate.ok, true)
  assert.equal(okGate.stale, false)
})

test('unknown verdicts count as not passed', async () => {
  const project = await store.createProject({ skillName: 'unknown-demo', displayName: 'U' })
  project.currentVersion = 1
  await standard.writeStandardFromItems(project, [{ id: 's1', text: 'A' }])
  const round = rounds.openRound(project, 1)
  rounds.acceptRound(project, round.n, 'r1')
  const report = {
    round: 1,
    version: 1,
    standardRevision: project.standard.revision,
    verdicts: [{ id: 's1', result: 'unknown', evidence: '证据不足' }],
    passed: 0,
    total: 1,
  }
  const view = scoring.scoreView(project, report)
  assert.deepEqual(view.verdicts, { s1: 'unknown' })
  assert.equal(scoring.publishGate(project, report).ok, false)
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
