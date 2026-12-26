import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-v2-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const { createProject, loadProject, saveProject, readSettings } = await import('../lib/project-store.js')
const { writeStandardFromItems, readStandard, agentItems, humanItems } = await import('../lib/standard.js')
const { createStudioV2 } = await import('../lib/studio-v2.js')
const { readLoop, readContract, readTestplan } = await import('../lib/studio-files.js')
const { listMemory, addMemory, memoryInjectionText } = await import('../lib/memory.js')

const skillsRoot = path.join(tmp, 'dsh', 'skills')

function userEvent(seq, text, kind = 'user') {
  return { type: 'user/message', seq, time: seq, data: { source: { kind }, content: [{ type: 'text', text }] } }
}
function assistantEvent(seq, text) {
  return { type: 'assistant/message', seq, time: seq, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }
}

function makeHost() {
  const sessions = new Map()
  const prompts = []
  const injections = []
  let n = 0
  let seq = 1
  let reply = '收到，我来做。'
  const host = {
    sessions,
    prompts,
    injections,
    setReply(text) {
      reply = text
    },
    async createSession(_cwd, role) {
      const id = `sess-${++n}`
      sessions.set(id, { id, role, events: [] })
      return id
    },
    async inject(sessionId, text) {
      injections.push({ sessionId, text })
      sessions.get(sessionId)?.events.push(userEvent(seq++, text, 'plugin'))
      return true
    },
    async send(sessionId, text) {
      const s = sessions.get(sessionId)
      if (!s) return { accepted: false }
      s.events.push(userEvent(seq++, text))
      s.events.push(assistantEvent(seq++, reply))
      return { accepted: true }
    },
    async prompt(sessionId, text) {
      prompts.push({ sessionId, text })
      const s = sessions.get(sessionId)
      if (s) {
        s.events.push(userEvent(seq++, text))
        const out = `好的：${String(text).slice(0, 16)}`
        s.events.push(assistantEvent(seq++, out))
        return out
      }
      return ''
    },
    async readEvents(sessionId) {
      const s = sessions.get(sessionId)
      if (!s) throw Object.assign(new Error('cold'), { code: 'session-cold' })
      return [...s.events]
    },
    async waitIdle() {
      return { idle: true }
    },
    agentRunning() {
      return false
    },
    async llmOnce({ prompt }) {
      const ids = [...String(prompt).matchAll(/\[id=([^\]]+)\]/g)].map((m) => m[1])
      const verdicts = ids.map((id) => ({ id, result: 'pass', evidence: `证据 ${id}` }))
      return JSON.stringify({ verdicts, notes: 'auditor note' })
    },
    async listSkills() {
      return []
    },
  }
  return host
}

async function makeProject(skillName = 'v2-demo') {
  const project = await createProject({ skillName, displayName: skillName })
  const dir = path.join(tmp, 'studio', 'projects', project.id, 'skill')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${skillName}\ndescription: demo\n---\n\n# Demo\n\nHello.\n`)
  return loadProject(project.id)
}

test('standard: kind normalization (agent default, human explicit) round-trips', async () => {
  const project = await makeProject('v2-std')
  const out = await writeStandardFromItems(project, [
    { id: 's1', text: 'agent 条' },
    { id: 'h1', text: '人工条', kind: 'human' },
  ])
  assert.equal(out.revision, 1)
  assert.deepEqual(out.standard.items, [
    { id: 's1', text: 'agent 条' },
    { id: 'h1', text: '人工条', kind: 'human' },
  ])
  const std = readStandard(await loadProject(project.id))
  assert.equal(agentItems(std.items).length, 1)
  assert.equal(humanItems(std.items).length, 1)
  assert.equal(humanItems(std.items)[0].id, 'h1')
})

test('v2 flow: open trial → send → wait → submit score → human reason required → human pass wakes creator', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-flow')
  await writeStandardFromItems(project, [
    { id: 's1', text: '检查点 A' },
    { id: 's2', text: '检查点 B' },
    { id: 'h1', text: '人工检查点 H', kind: 'human' },
  ])

  const trial = await studio.openTrial(project, { sync: true })
  assert.equal(trial.n, 1)
  assert.equal(trial.version, 1)
  assert.ok(trial.sessionId)
  assert.equal(host.sessions.get(trial.sessionId).role, 'tester')
  // tester brief injected, uses the version snapshot
  const inj = host.injections.find((x) => x.sessionId === trial.sessionId)
  assert.ok(inj && /加载者须知 v1/.test(inj.text))
  assert.ok(/Hello\./.test(inj.text))

  await studio.testerSend(project, { caseId: 'T1', text: '你好，测一下' })
  let fresh = await loadProject(project.id)
  const sent = host.sessions.get(trial.sessionId).events.find((e) => e.type === 'user/message' && /你好，测一下/.test(JSON.stringify(e.data)))
  assert.ok(sent)

  const waited = await studio.testerWait(project, { timeoutSec: 5 })
  assert.match(waited.reply, /收到，我来做/)

  const score = await studio.submitScore(project, { caseId: 'T1' })
  assert.equal(score.passed, 2)
  assert.equal(score.total, 2)
  assert.deepEqual(score.pendingHuman, ['h1'])
  assert.equal(score.agentVerdicts.length, 2)
  assert.match(score.transcriptPath, /scores/)
  const loopAfterSubmit = await readLoop(await loadProject(project.id))
  assert.equal(loopAfterSubmit.state, 'waiting_human')

  // fail without a reason is rejected
  await assert.rejects(
    () => studio.scoreHuman(project, { scoreId: score.id, items: [{ id: 'h1', result: 'fail', note: '  ' }], wake: false }),
    (e) => e.code === 'bad-score',
  )

  await studio.scoreHuman(project, { scoreId: score.id, items: [{ id: 'h1', result: 'fail', note: '不够具体' }] })
  const saved = JSON.parse(await fs.readFile(path.join(tmp, 'studio', 'projects', project.id, 'scores', `${score.id}.json`), 'utf8'))
  assert.equal(saved.pendingHuman.length, 0)
  assert.equal(saved.humanVerdicts[0].result, 'fail')
  assert.equal(saved.humanVerdicts[0].note, '不够具体')
  // the wake message to the creator carries the reason
  await new Promise((r) => setTimeout(r, 20))
  const wake = host.prompts.find((p) => /人工检查点已打全/.test(p.text))
  assert.ok(wake, 'creator woken after human scoring completes')
  assert.match(wake.text, /不够具体/)
  const loopAfterHuman = await readLoop(await loadProject(project.id))
  assert.equal(loopAfterHuman.state, 'running')

  fresh = await loadProject(project.id)
  const ov = await studio.overview(fresh)
  assert.equal(ov.view.passed, 2)
  assert.equal(ov.view.total, 3)
  assert.equal(ov.latestByCase.length, 1)
})

test('v2 flow: all-pass score + human pass completes', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-pass')
  await writeStandardFromItems(project, [
    { id: 's1', text: 'A' },
    { id: 'h1', text: 'H', kind: 'human' },
  ])
  await studio.openTrial(project, { sync: true })
  await studio.testerSend(project, { caseId: 'T2', text: 'go' })
  const score = await studio.submitScore(project, { caseId: 'T2' })
  await studio.scoreHuman(project, { scoreId: score.id, items: [{ id: 'h1', result: 'pass', note: '' }], wake: false })
  const { latestScorePerCase, scoreAllPass } = await import('../lib/scores.js')
  const list = await latestScorePerCase(project, 1)
  assert.equal(list.length, 1)
  assert.equal(scoreAllPass(list[0]), true)
})

test('v2 loop: pause / resume / done / stop + overview exposes loop', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-loop')
  assert.equal((await readLoop(project)).state, 'idle')
  assert.equal((await studio.loopAction(project, 'resume')).state, 'running')
  assert.equal((await studio.loopAction(project, 'pause')).state, 'paused')
  assert.equal((await studio.loopAction(project, 'done')).state, 'done')
  assert.equal((await studio.loopAction(project, 'stop')).state, 'stopped')
  const ov = await studio.overview(await loadProject(project.id))
  assert.equal(ov.loop.state, 'stopped')
})

test('memory: global + project add/list, injection text, legacy md migration', async () => {
  const host = makeHost()
  const project = await makeProject('v2-mem')
  await addMemory(project, { scope: 'global', text: '说话简洁一点' })
  await addMemory(project, { scope: 'project', text: '这个 skill 用中文' })
  const mem = await listMemory(project)
  assert.equal(mem.global.length, 1)
  assert.equal(mem.project.length, 1)
  const text = memoryInjectionText(project)
  assert.match(text, /说话简洁一点/)
  assert.match(text, /这个 skill 用中文/)

  // legacy markdown is migrated when memory.json is absent
  const p2 = await makeProject('v2-mem-legacy')
  const pdir = path.join(tmp, 'studio', 'projects', p2.id)
  await fs.writeFile(path.join(pdir, 'memory.md'), '- 旧记忆一\n- 旧记忆二\n', 'utf8')
  const legacy = await listMemory(p2)
  assert.equal(legacy.project.length, 2)
  assert.equal(legacy.project[0].text, '旧记忆一')
})

test('v2 tools registry: studio_* tools registered with output.render', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const defs = new Map()
  const tools = {
    register(def) {
      defs.set(def.name, def)
      return () => {}
    },
  }
  studio.registerTools(tools)
  for (const name of [
    'studio_state',
    'studio_trial_refresh',
    'studio_trial_open',
    'studio_trial_close',
    'studio_tester_send',
    'studio_tester_wait',
    'studio_tester_read',
    'studio_tester_stop',
    'studio_score_submit',
    'studio_scores',
    'studio_loop',
    'studio_memory_add',
    'studio_memory_list',
  ]) {
    assert.ok(defs.has(name), `missing tool ${name}`)
  }
  const state = defs.get('studio_state')
  assert.equal(state.output.schema.type, 'string')
  assert.equal(typeof state.output.render, 'function')
  assert.match(defs.get('studio_trial_open').description, /不能由创造者调用/)
  assert.match(defs.get('studio_trial_refresh').description, /不能由创造者调用/)
  // calling state from a non-creator agent is refused
  await assert.rejects(() => state.execute({}, { agent: { id: 'nobody' } }), (e) => e.code === 'forbidden')
})

test('creator tools cannot open/refresh trials: new trials are user-opened only', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const defs = new Map()
  studio.registerTools({ register(def) { defs.set(def.name, def); return () => {} } })
  const project = await makeProject('v2-no-self-open')
  project.creatorSessionId = `creator-${project.id}`
  await saveProject(project)
  for (const name of ['studio_trial_open', 'studio_trial_refresh']) {
    await assert.rejects(
      () => defs.get(name).execute({}, { agent: { id: project.creatorSessionId } }),
      (e) => e.code === 'user-trial-only',
    )
  }
  // nothing was created by the refused calls
  const ov = await studio.overview(await loadProject(project.id))
  assert.equal(ov.trial, null)
})

test('v2 HTTP routes: overview/get, trial/blocks, score/human, memory', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-http')
  await writeStandardFromItems(project, [
    { id: 's1', text: 'A' },
    { id: 'h1', text: 'H', kind: 'human' },
  ])
  await studio.openTrial(project, { sync: true })
  await studio.testerSend(project, { caseId: 'T1', text: 'hello' })
  const score = await studio.submitScore(project, { caseId: 'T1' })

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const route = studio.routes.find((r) => r.kind === 'exact' && r.path === url.pathname)
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, code: 'not-found', message: 'no route' }))
      return
    }
    void route.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/skill-studio`
  const post = async (name, body = {}) => {
    const res = await fetch(`${base}/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, ...(await res.json()) }
  }
  try {
    const ov = await post('overview/get', { id: project.id })
    assert.equal(ov.status, 200)
    assert.ok(ov.value.trial && ov.value.trial.n === 1)
    assert.equal(ov.value.latestByCase.length, 1)

    const blocks = await post('trial/blocks', { id: project.id, trial: 1 })
    assert.equal(blocks.status, 200)
    assert.ok(Array.isArray(blocks.value.blocks))

    const bad = await post('score/human', { id: project.id, scoreId: score.id, items: [{ id: 'h1', result: 'fail', note: '' }] })
    assert.equal(bad.status, 400)
    assert.equal(bad.code, 'bad-score')

    const good = await post('score/human', { id: project.id, scoreId: score.id, items: [{ id: 'h1', result: 'pass', note: '' }], wake: false })
    assert.equal(good.status, 200)
    assert.equal(good.value.score.pendingHuman.length, 0)

    const mem = await post('memory/add', { id: project.id, scope: 'global', text: '一条界面加的记忆' })
    assert.equal(mem.status, 200)
    const memList = await post('memory/list', { id: project.id })
    assert.ok(memList.value.memory.global.some((e) => e.text === '一条界面加的记忆'))
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('single-turn case tested twice: each score has its own attempt, window and anchor', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-repeat')
  await writeStandardFromItems(project, [{ id: 's1', text: 'A' }])
  const trial = await studio.openTrial(project, { sync: true })

  await studio.testerSend(project, { caseId: 'T1', text: 'first ask' })
  const first = await studio.submitScore(project, { caseId: 'T1' })
  assert.equal(first.attempt, 1)
  assert.equal(first.id, 't1-T1-1')
  assert.ok(Number.isFinite(first.anchorSeq))
  assert.ok(Number.isFinite(first.toSeq))

  await studio.testerSend(project, { caseId: 'T1', text: 'second ask' })
  const second = await studio.submitScore(project, { caseId: 'T1' })
  assert.equal(second.attempt, 2)
  assert.equal(second.id, 't1-T1-2')
  assert.ok(second.fromSeq >= first.toSeq)
  assert.ok(second.anchorSeq > first.anchorSeq)

  // each transcript only contains its own run, not the previous one
  const text1 = await fs.readFile(first.transcriptPath, 'utf8')
  const text2 = await fs.readFile(second.transcriptPath, 'utf8')
  assert.match(text1, /first ask/)
  assert.doesNotMatch(text1, /second ask/)
  assert.match(text2, /second ask/)
  assert.doesNotMatch(text2, /first ask/)

  // both runs exist in the trial; both scores are listed; latestByCase = attempt 2
  const trialDoc = JSON.parse(await fs.readFile(path.join(tmp, 'studio', 'projects', project.id, 'trials', String(trial.n), 'trial.json'), 'utf8'))
  assert.deepEqual(trialDoc.cases.map((c) => [c.caseId, c.attempt, c.status]), [['T1', 1, 'scored'], ['T1', 2, 'scored']])
  const fresh = await loadProject(project.id)
  const scores = await studio.scoresFor(fresh, { trialN: trial.n })
  assert.deepEqual(scores.map((s) => s.attempt), [1, 2])
  const ov = await studio.overview(fresh)
  assert.equal(ov.scores.length, 2)
  assert.equal(ov.latestByCase.length, 1)
  assert.equal(ov.latestByCase[0].attempt, 2)

  // submitting again without a new send is idempotent (no duplicate card)
  const again = await studio.submitScore(fresh, { caseId: 'T1' })
  assert.equal(again.id, second.id)
  assert.equal((await studio.scoresFor(fresh, { trialN: trial.n })).length, 2)
})

test('multi-turn flow of one case is one attempt, anchored to its final assistant output', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-multi')
  await writeStandardFromItems(project, [{ id: 's1', text: 'A' }])
  const trial = await studio.openTrial(project, { sync: true })

  await studio.testerSend(project, { caseId: 'T1', text: 'turn one' })
  await studio.testerSend(project, { caseId: 'T1', text: 'turn two' })
  const score = await studio.submitScore(project, { caseId: 'T1' })
  assert.equal(score.attempt, 1)
  const text = await fs.readFile(score.transcriptPath, 'utf8')
  assert.match(text, /turn one/)
  assert.match(text, /turn two/)
  const trialDoc = JSON.parse(await fs.readFile(path.join(tmp, 'studio', 'projects', project.id, 'trials', String(trial.n), 'trial.json'), 'utf8'))
  assert.equal(trialDoc.cases.length, 1)
  assert.equal(trialDoc.cases[0].anchorSeq, score.anchorSeq)
})

test('old score without anchor falls back to its trial case lastSeq', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-legacy-anchor')
  await writeStandardFromItems(project, [{ id: 's1', text: 'A' }])
  const trial = await studio.openTrial(project, { sync: true })
  await studio.testerSend(project, { caseId: 'T1', text: 'hello' })
  const score = await studio.submitScore(project, { caseId: 'T1' })
  // simulate a score written by the previous version (no anchor fields)
  const scoreFile = path.join(tmp, 'studio', 'projects', project.id, 'scores', `${score.id}.json`)
  const raw = JSON.parse(await fs.readFile(scoreFile, 'utf8'))
  delete raw.anchorSeq
  delete raw.toSeq
  delete raw.fromSeq
  delete raw.attempt
  await fs.writeFile(scoreFile, JSON.stringify(raw, null, 2))
  const fresh = await loadProject(project.id)
  const list = await studio.scoresFor(fresh, { trialN: trial.n })
  assert.equal(list.length, 1)
  assert.equal(list[0].attempt, 1)
  assert.equal(list[0].anchorSeq, score.anchorSeq)
})

test('human checkpoints: finishing one score card never resumes iteration while other cards are pending', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-human-gate')
  await writeStandardFromItems(project, [
    { id: 's1', text: 'A' },
    { id: 'h1', text: 'H', kind: 'human' },
  ])
  await studio.openTrial(project, { sync: true })
  await studio.testerSend(project, { caseId: 'T1', text: 'one' })
  const first = await studio.submitScore(project, { caseId: 'T1' })
  await studio.testerSend(project, { caseId: 'T2', text: 'two' })
  const second = await studio.submitScore(project, { caseId: 'T2' })
  assert.deepEqual(first.pendingHuman, ['h1'])
  assert.deepEqual(second.pendingHuman, ['h1'])

  // grade the first card → the trial is NOT done
  await studio.scoreHuman(await loadProject(project.id), { scoreId: first.id, items: [{ id: 'h1', result: 'pass', note: '' }], wake: true })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal((await readLoop(await loadProject(project.id))).state, 'waiting_human')
  assert.equal(host.prompts.filter((p) => /人工检查点已打全/.test(p.text)).length, 0)
  const halfway = await loadProject(project.id)
  await assert.rejects(() => studio.openTrial(halfway), (e) => e.code === 'human-pending')
  await assert.rejects(() => studio.loopAction(halfway, 'resume'), (e) => e.code === 'human-pending')

  // grade the last card → the creator is woken with the aggregate of ALL cards
  await studio.scoreHuman(await loadProject(project.id), { scoreId: second.id, items: [{ id: 'h1', result: 'fail', note: '不够具体' }], wake: true })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal((await readLoop(await loadProject(project.id))).state, 'running')
  const wake = host.prompts.find((p) => /人工检查点已打全/.test(p.text))
  assert.ok(wake)
  assert.match(wake.text, /实验田 1 · 共 2 张分数卡/)
  assert.match(wake.text, /T1/)
  assert.match(wake.text, /T2/)
  assert.match(wake.text, /不够具体/)
  assert.match(wake.text, /未全过/)
})

test('same case tested twice: creator stays waiting until both score cards have human verdicts', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-human-repeat')
  await writeStandardFromItems(project, [
    { id: 's1', text: 'A' },
    { id: 'h1', text: 'H', kind: 'human' },
  ])
  await studio.openTrial(project, { sync: true })
  await studio.testerSend(project, { caseId: 'T1', text: 'run one' })
  const a = await studio.submitScore(project, { caseId: 'T1' })
  await studio.testerSend(project, { caseId: 'T1', text: 'run two' })
  const b = await studio.submitScore(project, { caseId: 'T1' })
  assert.equal(a.attempt, 1)
  assert.equal(b.attempt, 2)

  await studio.scoreHuman(await loadProject(project.id), { scoreId: a.id, items: [{ id: 'h1', result: 'pass', note: '' }], wake: true })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal((await readLoop(await loadProject(project.id))).state, 'waiting_human')
  assert.equal(host.prompts.filter((p) => /人工检查点已打全/.test(p.text)).length, 0)

  await studio.scoreHuman(await loadProject(project.id), { scoreId: b.id, items: [{ id: 'h1', result: 'pass', note: '' }], wake: true })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal((await readLoop(await loadProject(project.id))).state, 'running')
  const wake = host.prompts.find((p) => /人工检查点已打全/.test(p.text))
  assert.ok(wake)
  assert.match(wake.text, /第2次/)
})

test('force open: user can skip pending human verdicts and retest; old cards stay on disk', async () => {
  const host = makeHost()
  const studio = createStudioV2(host)
  const project = await makeProject('v2-force-open')
  await writeStandardFromItems(project, [
    { id: 's1', text: 'A' },
    { id: 'h1', text: 'H', kind: 'human' },
  ])
  await studio.openTrial(project, { sync: true })
  await studio.testerSend(project, { caseId: 'T1', text: 'one' })
  const score = await studio.submitScore(project, { caseId: 'T1' })
  assert.deepEqual(score.pendingHuman, ['h1'])

  const blocked = await loadProject(project.id)
  await assert.rejects(() => studio.openTrial(blocked), (e) => e.code === 'human-pending')
  const next = await studio.openTrial(await loadProject(project.id), { sync: true, force: true })
  assert.equal(next.n, 2)
  assert.equal(next.status, 'open')

  const fresh = await loadProject(project.id)
  const ov = await studio.overview(fresh)
  assert.equal(ov.trial.n, 2)
  assert.equal(ov.trial.status, 'open')
  // 旧实验田的待判分数卡原样保留，可回看
  const old = await studio.scoresFor(fresh, { trialN: 1 })
  assert.equal(old.length, 1)
  assert.deepEqual(old[0].pendingHuman, ['h1'])
})

test('promptCreator retries once when a turn ends with no visible text', async () => {
  const { promptCreator } = await import('../lib/http.js')
  const host = makeHost()
  const project = await makeProject('v2-empty-reply')
  project.creatorSessionId = `creator-${project.id}`
  await saveProject(project)
  let calls = 0
  host.prompt = async (sessionId, text) => {
    calls += 1
    host.prompts.push({ sessionId, text })
    return calls === 1 ? '' : '好的，这是正文'
  }
  const reply = await promptCreator(host, await loadProject(project.id), 'hi')
  assert.equal(reply, '好的，这是正文')
  assert.equal(calls, 2)
  assert.match(host.prompts[1].text, /没有产出任何正文/)
})
