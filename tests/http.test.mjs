import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-http-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const { makeRoutes } = await import('../lib/http.js')

const skillsRoot = path.join(tmp, 'dsh', 'skills')
const workDir = (id) => path.join(tmp, 'studio', 'projects', id, 'skill')

function userEvent(seq, text, kind = 'user') {
  return {
    type: 'user/message',
    seq,
    time: seq,
    data: { id: `m${seq}`, role: 'user', source: { kind }, content: [{ type: 'text', text }] },
  }
}

function assistantEvent(seq, text) {
  return {
    type: 'assistant/message',
    seq,
    time: seq,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `m${seq}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text }],
      },
    },
  }
}

function makeFakeHost() {
  const sessions = new Map()
  const notices = []
  const sent = []
  const prompts = []
  const llmCalls = []
  let counter = 0
  let onPrompt = null

  const host = {
    sessions,
    notices,
    sent,
    prompts,
    llmCalls,
    created: [],
    setOnPrompt(fn) {
      onPrompt = fn
    },
    async createSession(cwd, role) {
      const id = `sess-${++counter}`
      host.created.push({ id, cwd, role })
      sessions.set(id, { id, cwd, events: [] })
      return id
    },
    async inject(sessionId, text) {
      notices.push({ sessionId, text })
      sessions.get(sessionId)?.events.push(userEvent(1000 + notices.length, text, 'injected'))
    },
    async send(sessionId, text) {
      sent.push({ sessionId, text })
      const session = sessions.get(sessionId)
      if (session) session.events.push(userEvent(session.events.length, text))
    },
    async prompt(sessionId, text) {
      prompts.push({ sessionId, text })
      const session = sessions.get(sessionId)
      if (session) session.events.push(userEvent(session.events.length, text))
      if (onPrompt) await onPrompt(sessionId, text)
      if (session) {
        const reply = `好的：${text.slice(0, 20)}`
        session.events.push(assistantEvent(session.events.length, reply))
        return reply
      }
      return ''
    },
    async readEvents(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) throw Object.assign(new Error('session cold'), { code: 'session-cold' })
      return [...session.events]
    },
    async llmOnce({ system, prompt }) {
      llmCalls.push({ system, prompt })
      const ids = [...prompt.matchAll(/\[id=([^\]]+)\]/g)].map((m) => m[1])
      const verdicts = ids.map((id) => ({ id, result: 'pass', evidence: `记录里满足 ${id}` }))
      return JSON.stringify({ verdicts, notes: '' })
    },
    async listSkills() {
      return [{ name: 'bundled-x', description: '内置技能', source: 'bundled' }]
    },
    async readSkill(name) {
      if (name !== 'bundled-x') return null
      return { name: 'bundled-x', description: '内置技能', content: '# 内置技能正文\n\n照做。' }
    },
  }
  return host
}

const host = makeFakeHost()
const routes = makeRoutes(host)
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const route = routes.find((r) => r.kind === 'exact' && r.path === url.pathname)
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'not-found', message: 'no route' }))
    return
  }
  route.handler(req, res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/api/skill-studio`

async function post(route, body = {}) {
  const res = await fetch(`${base}/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  return { status: res.status, ...json }
}

test('create → creator message → auto round1 → prompt → transcript → accept → report', async () => {
  const created = await post('project/create', { displayName: '打个招呼', skillName: 'http-demo', description: '打招呼 demo' })
  assert.equal(created.status, 200, JSON.stringify(created))
  const project = created.value.project
  assert.equal(project.skillName, 'http-demo')
  assert.ok(project.creatorSessionId)
  assert.equal(host.notices.length, 1)
  assert.match(host.notices[0].text, /skill 创造者/)
  assert.match(host.notices[0].text, /http-demo/)

  const createdId = project.id
  host.setOnPrompt(async (sessionId, text) => {
    if (sessionId !== project.creatorSessionId) return
    if (!text.includes('打个招呼') || !text.includes('标准')) return
    const dir = workDir(createdId)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
      path.join(dir, 'SKILL.md'),
      '---\nname: http-demo\ndescription: 打招呼\n---\n\n# 打个招呼\n\n先问候再列三条。\n',
    )
    await fs.writeFile(
      path.join(tmp, 'studio', 'projects', createdId, 'standard.json'),
      JSON.stringify({ items: [{ id: 's1', text: '先一句话问候' }, { id: 's2', text: '列出三条今天宜做的事' }] }),
    )
  })

  const msg = await post('creator/message', {
    id: createdId,
    text: '做一个 skill：当用户说「打个招呼」时先问候再列三条今天宜做的事；标准也写一下。',
  })
  assert.equal(msg.status, 200, JSON.stringify(msg))
  assert.match(msg.value.reply, /好的/)
  assert.equal(msg.value.project.currentVersion, 1)
  assert.equal(msg.value.round.n, 1)
  assert.equal(msg.value.round.version, 1)
  assert.ok(msg.value.round.sessionId)
  assert.equal(msg.value.round.status, 'open')
  assert.equal(msg.value.project.standard.revision, 1)
  assert.equal(msg.value.project.standard.items.length, 2)

  // second creator message must not auto-create another round
  const msg2 = await post('creator/message', { id: createdId, text: '再确认一下' })
  assert.equal(msg2.value.round, null)
  assert.equal(msg2.value.project.rounds.length, 1)

  const got = await post('project/get', { id: createdId })
  assert.equal(got.status, 200)
  assert.equal(got.value.score.aligned, false)
  assert.equal(got.value.gate.stale, true)
  assert.deepEqual(got.value.score.verdicts, { s1: null, s2: null })

  // round/prompt forwards to the trial session
  const round1 = msg.value.round
  const pr = await post('round/prompt', { id: createdId, text: '打个招呼' })
  assert.equal(pr.status, 200, JSON.stringify(pr))
  assert.equal(host.sent.at(-1).sessionId, round1.sessionId)
  assert.equal(host.sent.at(-1).text, '打个招呼')

  const tr = await post('round/transcript', { id: createdId })
  assert.equal(tr.status, 200)
  assert.equal(tr.value.live, true)
  assert.match(tr.value.text, /打个招呼/)

  // tester brief embeds the round's frozen snapshot, not the live skill file
  const brief = host.notices.find((n) => n.sessionId === round1.sessionId)
  assert.ok(brief, 'tester brief injected when the round opened')
  assert.match(brief.text, /加载者须知 v1/)
  assert.match(brief.text, /先问候再列三条/)
  assert.match(brief.text, /不要用 skill 工具加载/)

  // live skill edited after round start → a session without the brief still gets the frozen v1 text
  const originalSkill = '---\nname: http-demo\ndescription: 打招呼\n---\n\n# 打个招呼\n\n先问候再列三条。\n'
  await fs.writeFile(path.join(workDir(createdId), 'SKILL.md'), '---\nname: http-demo\ndescription: x\n---\n\n# 第二版正文\n')
  host.sessions.get(round1.sessionId).events = []
  // pretend the session lost its brief (old session / inject unavailable): drop the remembered flag too
  const studioFile = path.join(tmp, 'studio', 'projects', createdId, 'studio.json')
  const doc = JSON.parse(await fs.readFile(studioFile, 'utf8'))
  doc.rounds[0].noticeInjected = false
  await fs.writeFile(studioFile, JSON.stringify(doc))
  const originalInject = host.inject
  host.inject = async () => false
  try {
    const again = await post('round/prompt', { id: createdId, text: '第三次' })
    assert.equal(again.status, 200, JSON.stringify(again))
  } finally {
    host.inject = originalInject
  }
  const payload = host.sent.at(-1).text
  assert.match(payload, /加载者须知 v1/)
  assert.match(payload, /先问候再列三条/)
  assert.doesNotMatch(payload, /第二版正文/)
  assert.match(payload, /第三次$/)
  await fs.writeFile(path.join(workDir(createdId), 'SKILL.md'), originalSkill)

  const accepted = await post('round/accept', { id: createdId })
  assert.equal(accepted.status, 200, JSON.stringify(accepted))
  assert.equal(accepted.value.report.round, 1)
  assert.equal(accepted.value.report.passed, 2)
  assert.equal(accepted.value.report.total, 2)
  assert.equal(accepted.value.report.verdicts.length, 2)
  assert.match(accepted.value.creatorReply, /好的/)
  assert.equal(accepted.value.score.aligned, true)
  assert.equal(accepted.value.score.passed, 2)
  // creator was notified with the report summary
  const notify = host.prompts.at(-1)
  assert.match(notify.text, /第 1 轮验收报告/)
  assert.match(notify.text, /全部通过/)
  assert.equal(host.llmCalls.length, 1)
  assert.match(host.llmCalls[0].prompt, /\[id=s1\]/)

  // report file exists and round accepted
  const reportFile = path.join(tmp, 'studio', 'projects', createdId, 'reports', 'r1.json')
  assert.ok((await fs.stat(reportFile)).isFile())
  const snapshot = path.join(tmp, 'studio', 'projects', createdId, 'rounds', 'r1.transcript.txt')
  assert.match(await fs.readFile(snapshot, 'utf8'), /打个招呼/)
})

test('file/save records manual version and notifies creator with diff', async () => {
  const state = await post('state', {})
  const id = state.value.projects.find((p) => p.skillName === 'http-demo').id
  const before = host.prompts.length
  const saved = await post('file/save', {
    id,
    path: 'SKILL.md',
    content: '---\nname: http-demo\ndescription: 打招呼 v2\n---\n\n# 打个招呼\n\n先问候再列三条。\n',
  })
  assert.equal(saved.status, 200, JSON.stringify(saved))
  assert.equal(saved.value.version.n, 2)
  assert.equal(saved.value.version.by, 'manual')
  assert.equal(saved.value.version.changeNote, '手动修改')
  assert.equal(saved.value.diff.changed, 1)
  assert.match(saved.value.creatorReply, /好的/)
  const sheet = host.prompts.at(-1)
  assert.equal(host.prompts.length, before + 1)
  assert.match(sheet.text, /手动改了 skill 文件：SKILL\.md（\+0 −0 ~1）/)

  // tree/read reflect the new file
  const tree = await post('file/tree', { id })
  assert.ok(tree.value.files.some((f) => f.path === 'SKILL.md'))
  const read = await post('file/read', { id, path: 'SKILL.md' })
  assert.match(read.value.content, /打招呼 v2/)

  // path escape rejected
  const escaped = await post('file/read', { id, path: '../standard.json' })
  assert.equal(escaped.status, 400)
  assert.equal(escaped.code, 'bad-path')
})

test('round/next opens a new round on the latest version after accept', async () => {
  const state = await post('state', {})
  const id = state.value.projects.find((p) => p.skillName === 'http-demo').id
  // round 1 is accepted on v1; the manual save made v2; next opens round 2 on v2
  const next = await post('round/next', { id })
  assert.equal(next.status, 200, JSON.stringify(next))
  assert.equal(next.value.created, true)
  assert.equal(next.value.round.n, 2)
  assert.equal(next.value.round.version, 2)
  assert.equal(next.value.round.status, 'open')
  assert.ok(next.value.round.sessionId)

  // prompt + accept round 2 (v2)
  const prompted = await post('round/prompt', { id, text: '打个招呼 v2' })
  assert.equal(prompted.status, 200)
  const accepted = await post('round/accept', { id })
  assert.equal(accepted.status, 200, JSON.stringify(accepted))
  assert.equal(accepted.value.report.version, 2)
  // report summary points back at the comparable previous round (round 1, 2/2)
  assert.match(host.prompts.at(-1).text, /第 2 轮验收报告/)
  assert.match(host.prompts.at(-1).text, /上一轮 2\/2/)

  // changing the skill to v3 invalidates the report
  const saved = await post('file/save', {
    id,
    path: 'SKILL.md',
    content: '---\nname: http-demo\ndescription: 打招呼 v3\n---\n\n# v3\n',
  })
  assert.equal(saved.value.version.n, 3)
  const got = await post('project/get', { id })
  assert.equal(got.value.score.aligned, false)
  assert.equal(got.value.gate.stale, true)
})

test('reopen voids an open round and starts a fresh one on the same version', async () => {
  const state = await post('state', {})
  const id = state.value.projects.find((p) => p.skillName === 'http-demo').id
  // currently no open round → next opens round 3 on v3
  const started = await post('round/next', { id })
  assert.equal(started.status, 200, JSON.stringify(started))
  assert.equal(started.value.round.n, 3)
  const reopened = await post('round/reopen', { id })
  assert.equal(reopened.status, 200, JSON.stringify(reopened))
  assert.equal(reopened.value.voided, 3)
  assert.equal(reopened.value.round.n, 4)
  assert.equal(reopened.value.round.version, 3)
  assert.equal(reopened.value.round.status, 'open')
  assert.ok(reopened.value.round.sessionId)
  const got = await post('project/get', { id })
  assert.equal(got.value.project.rounds.find((r) => r.n === 3).status, 'void')
})

test('publish gate, preview, name conflict, publish and unconfigured sync', async () => {
  const state = await post('state', {})
  const id = state.value.projects.find((p) => p.skillName === 'http-demo').id
  // round 4 is open on v3; accept to get aligned all-pass report
  const accepted = await post('round/accept', { id })
  assert.equal(accepted.status, 200, JSON.stringify(accepted))
  assert.equal(accepted.value.report.version, 3)
  const preview = await post('publish/preview', { id })
  assert.equal(preview.status, 200)
  assert.equal(preview.value.gate.ok, true)
  assert.equal(preview.value.nameConflict, false)
  assert.equal(preview.value.fields.skillName, 'http-demo')
  assert.equal(preview.value.github.configured, false)
  assert.equal(preview.value.github.default, false)

  // name conflict with an existing skill dir
  await fs.mkdir(path.join(skillsRoot, 'taken-name'), { recursive: true })
  const conflictPreview = await post('publish/preview', { id, skillName: 'taken-name' })
  assert.equal(conflictPreview.value.nameConflict, true)
  const blocked = await post('publish', { id, skillName: 'taken-name' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.code, 'name-taken')

  const published = await post('publish', { id, description: '发不出去的描述', syncGithub: true })
  assert.equal(published.status, 200, JSON.stringify(published))
  assert.equal(published.value.project.status, 'published')
  assert.equal(published.value.project.publishedVersion, 3)
  assert.equal(published.value.sync.status, 'unconfigured')
  const skillText = await fs.readFile(path.join(skillsRoot, 'http-demo', 'SKILL.md'), 'utf8')
  assert.match(skillText, /发不出去的描述/)

  // published project cannot be deleted
  const del = await post('project/delete', { id })
  assert.equal(del.status, 409)
  assert.equal(del.code, 'cannot-delete')

  // settings set/get
  const set = await post('settings/set', { github: { repoDir: '' }, roles: { auditor: { provider: 'p', model: 'm' } } })
  assert.equal(set.status, 200)
  assert.equal(set.value.settings.roles.auditor.provider, 'p')
  const get = await post('settings/get', {})
  assert.equal(get.value.settings.roles.auditor.model, 'm')
})

test('project/import copies existing skill into a project v1; delete removes draft only', async () => {
  await fs.mkdir(path.join(skillsRoot, 'import-me', 'scripts'), { recursive: true })
  await fs.writeFile(path.join(skillsRoot, 'import-me', 'SKILL.md'), '---\nname: import-me\ndescription: 现成的\n---\n')
  await fs.writeFile(path.join(skillsRoot, 'import-me', 'scripts', 'a.js'), 'console.log(1)\n')

  const imported = await post('project/import', { skillName: 'import-me' })
  assert.equal(imported.status, 200, JSON.stringify(imported))
  const project = imported.value.project
  assert.equal(project.origin.type, 'existing')
  assert.equal(project.currentVersion, 1)
  assert.equal(project.versions[0].by, 'import')
  assert.ok(project.creatorSessionId)

  const missing = await post('project/import', { skillName: 'does-not-exist' })
  assert.equal(missing.status, 404)

  const dup = await post('project/import', { skillName: 'import-me' })
  assert.equal(dup.status, 409)
  assert.equal(dup.code, 'name-taken')

  // accepting with an empty standard must fail with no-standard
  const noStd = await post('round/start', { id: project.id })
  assert.equal(noStd.status, 200, JSON.stringify(noStd))
  const badAccept = await post('round/accept', { id: project.id })
  assert.equal(badAccept.status, 400)
  assert.equal(badAccept.code, 'no-standard')

  const del = await post('project/delete', { id: project.id })
  assert.equal(del.status, 200)
  assert.equal(del.value.deleted, true)
  // skill directory itself is untouched
  assert.ok((await fs.stat(path.join(skillsRoot, 'import-me', 'SKILL.md'))).isFile())
})

test('round/start without a version errors, unknown route 404, bad method 405', async () => {
  const created = await post('project/create', { skillName: 'empty-demo', displayName: 'Empty' })
  const id = created.value.project.id
  const start = await post('round/start', { id })
  assert.equal(start.status, 400)
  assert.equal(start.code, 'no-version')

  const del = await post('project/delete', { id })
  assert.equal(del.status, 200)

  const unknown = await post('no-such-route', {})
  assert.equal(unknown.status, 404)
  const res = await fetch(`${base}/state`, { method: 'GET' })
  assert.equal(res.status, 405)
})

test('inventory/list merges local skills and host extras', async () => {
  const list = await post('inventory/list', {})
  assert.equal(list.status, 200)
  const names = list.value.skills.map((s) => s.name)
  assert.ok(names.includes('http-demo'))
  assert.ok(names.includes('import-me'))
  assert.ok(names.includes('bundled-x'))
  assert.equal(list.value.skills.find((s) => s.name === 'bundled-x').writable, false)
  assert.equal(list.value.skills.find((s) => s.name === 'http-demo').writable, true)
})

test('project/delete moves the isolated draft out of the store so the name can be reused', async () => {
  const created = await post('project/create', { skillName: 'trash-me', displayName: 'Trash' })
  assert.equal(created.status, 200, JSON.stringify(created))
  const id = created.value.project.id
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: trash-me\ndescription: d\n---\n')
  // 草稿留在隔离区，不进本机技能库
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'trash-me')), (e) => e.code === 'ENOENT')

  const del = await post('project/delete', { id })
  assert.equal(del.status, 200, JSON.stringify(del))
  assert.ok(del.value.trashedTo)
  await assert.rejects(() => fs.stat(path.join(workDir(id), 'SKILL.md')), (e) => e.code === 'ENOENT')
  assert.ok((await fs.stat(path.join(del.value.trashedTo, 'SKILL.md'))).isFile())
  // 技能库始终没有被碰
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'trash-me')), (e) => e.code === 'ENOENT')

  const again = await post('project/create', { skillName: 'trash-me', displayName: 'Trash again' })
  assert.equal(again.status, 200, JSON.stringify(again))
  // cleanup the second draft too
  await post('project/delete', { id: again.value.project.id })
})

test('project/import copies a read-only bundled skill into a new writable draft', async () => {
  const imported = await post('project/import', { skillName: 'bundled-x' })
  assert.equal(imported.status, 200, JSON.stringify(imported))
  const project = imported.value.project
  assert.equal(project.skillName, 'bundled-x-copy')
  assert.equal(project.origin.type, 'new')
  assert.equal(project.origin.originalName, 'bundled-x')
  assert.equal(project.currentVersion, 1)
  assert.equal(imported.value.copiedFrom, 'bundled-x')
  const text = await fs.readFile(path.join(workDir(project.id), 'SKILL.md'), 'utf8')
  assert.match(text, /name: bundled-x-copy/)
  assert.match(text, /内置技能正文/)
  // 只读 skill 复制为草稿后同样隔离在项目目录里，不进技能库
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'bundled-x-copy')), (e) => e.code === 'ENOENT')

  // a custom new name also works
  const custom = await post('project/import', { skillName: 'bundled-x', newName: 'bundled-renamed' })
  assert.equal(custom.status, 200, JSON.stringify(custom))
  assert.equal(custom.value.project.skillName, 'bundled-renamed')
  assert.ok((await fs.stat(path.join(workDir(custom.value.project.id), 'SKILL.md'))).isFile())
})

test('creator and tester sessions are created with their role', async () => {
  const roles = host.created.map((entry) => entry.role).filter(Boolean)
  assert.ok(roles.includes('creator'))
  assert.ok(roles.includes('tester'))
})

test('round/from-version restores an old version as a new version and opens a new round', async () => {
  const created = await post('project/create', { skillName: 'version-demo', displayName: 'V' })
  const id = created.value.project.id
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: version-demo\ndescription: v1\n---\nV1\n')
  const sync1 = await post('project/sync', { id })
  assert.equal(sync1.value.project.currentVersion, 1)
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: version-demo\ndescription: v2\n---\nV2\n')
  const sync2 = await post('project/sync', { id })
  assert.equal(sync2.value.project.currentVersion, 2)

  const r = await post('round/from-version', { id, version: 1 })
  assert.equal(r.status, 200, JSON.stringify(r))
  assert.equal(r.value.restoredFromVersion, 1)
  assert.equal(r.value.version.n, 3)
  assert.equal(r.value.round.version, 3)
  const text = await fs.readFile(path.join(workDir(id), 'SKILL.md'), 'utf8')
  assert.match(text, /V1/)

  const bad = await post('round/from-version', { id, version: 99 })
  assert.equal(bad.status, 400)
  assert.equal(bad.code, 'no-version')
  await post('project/delete', { id })
})

test('project/variant keeps the original installed in the library; draft stays isolated; publish coexist installs the variant', async () => {
  await fs.mkdir(path.join(skillsRoot, 'origin-skill'), { recursive: true })
  await fs.writeFile(path.join(skillsRoot, 'origin-skill', 'SKILL.md'), '---\nname: origin-skill\ndescription: orig\n---\nbody\n')
  const imp = await post('project/import', { skillName: 'origin-skill' })
  assert.equal(imp.status, 200, JSON.stringify(imp))
  const id = imp.value.project.id

  const v = await post('project/variant', { id, newName: 'origin-skill-v2' })
  assert.equal(v.status, 200, JSON.stringify(v))
  assert.equal(v.value.project.skillName, 'origin-skill-v2')
  assert.equal(v.value.project.origin.variant, true)
  assert.equal(v.value.project.origin.movedOut, false)
  // 原版不动，新名字也没有提前占技能库
  assert.ok((await fs.stat(path.join(skillsRoot, 'origin-skill', 'SKILL.md'))).isFile())
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'origin-skill-v2')), (e) => e.code === 'ENOENT')
  assert.ok((await fs.stat(path.join(workDir(id), 'SKILL.md'))).isFile())

  const again = await post('project/variant', { id, newName: 'another-name' })
  assert.equal(again.status, 400)

  // variant must pick a mode when publishing
  const noMode = await post('publish', { id })
  assert.equal(noMode.status, 400)

  const pub = await post('publish', { id, mode: 'coexist' })
  assert.equal(pub.status, 200, JSON.stringify(pub))
  assert.equal(pub.value.project.status, 'published')
  assert.equal(pub.value.project.origin.movedOut, false)
  assert.equal(pub.value.project.origin.variant, false)
  assert.ok((await fs.stat(path.join(skillsRoot, 'origin-skill', 'SKILL.md'))).isFile())
  assert.ok((await fs.stat(path.join(skillsRoot, 'origin-skill-v2', 'SKILL.md'))).isFile())
})

test('publish replace lets the variant take over the original name and archives the replaced original', async () => {
  await fs.mkdir(path.join(skillsRoot, 'origin-two'), { recursive: true })
  await fs.writeFile(path.join(skillsRoot, 'origin-two', 'SKILL.md'), '---\nname: origin-two\ndescription: orig2\n---\nbody2\n')
  const imp = await post('project/import', { skillName: 'origin-two' })
  assert.equal(imp.status, 200, JSON.stringify(imp))
  const id = imp.value.project.id
  const v = await post('project/variant', { id, newName: 'origin-two-var' })
  assert.equal(v.status, 200, JSON.stringify(v))
  // 改一下隔离草稿，确认发布的是变种内容
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: origin-two\ndescription: orig2\n---\nvariant body\n')

  const preview = await post('publish/preview', { id, mode: 'replace' })
  assert.equal(preview.status, 200, JSON.stringify(preview))
  assert.equal(preview.value.fields.skillName, 'origin-two')
  assert.deepEqual(preview.value.variant.modes, ['replace', 'coexist'])

  const pub = await post('publish', { id, mode: 'replace' })
  assert.equal(pub.status, 200, JSON.stringify(pub))
  assert.equal(pub.value.project.skillName, 'origin-two')
  const installed = await fs.readFile(path.join(skillsRoot, 'origin-two', 'SKILL.md'), 'utf8')
  assert.match(installed, /variant body/)
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'origin-two-var')), (e) => e.code === 'ENOENT')
  const archived = path.join(tmp, 'studio', 'archive', id, 'origin-two', 'SKILL.md')
  assert.match(await fs.readFile(archived, 'utf8'), /body2/)
})

test('deleting a variant draft leaves the original installed and never puts the variant in the library', async () => {
  await fs.mkdir(path.join(skillsRoot, 'origin-three'), { recursive: true })
  await fs.writeFile(path.join(skillsRoot, 'origin-three', 'SKILL.md'), '---\nname: origin-three\ndescription: orig3\n---\nbody3\n')
  const imp = await post('project/import', { skillName: 'origin-three' })
  const id = imp.value.project.id
  const v = await post('project/variant', { id, newName: 'origin-three-var' })
  assert.equal(v.status, 200, JSON.stringify(v))
  const del = await post('project/delete', { id })
  assert.equal(del.status, 200, JSON.stringify(del))
  assert.ok((await fs.stat(path.join(skillsRoot, 'origin-three', 'SKILL.md'))).isFile())
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'origin-three-var')), (e) => e.code === 'ENOENT')
  await assert.rejects(() => fs.stat(path.join(workDir(id), 'SKILL.md')), (e) => e.code === 'ENOENT')
})

test('project/original-status flags a tampered draft copy and restore-original puts it back', async () => {
  await fs.mkdir(path.join(skillsRoot, 'origin-four'), { recursive: true })
  await fs.writeFile(path.join(skillsRoot, 'origin-four', 'SKILL.md'), '---\nname: origin-four\ndescription: orig4\n---\nbody4\n')
  const imp = await post('project/import', { skillName: 'origin-four' })
  assert.equal(imp.status, 200, JSON.stringify(imp))
  const id = imp.value.project.id
  const before = await post('project/original-status', { id })
  assert.equal(before.value.applicable, true)
  assert.equal(before.value.changed, false)
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), 'tampered')
  const after = await post('project/original-status', { id })
  assert.equal(after.value.changed, true)
  const restored = await post('project/restore-original', { id })
  assert.equal(restored.status, 200, JSON.stringify(restored))
  const text = await fs.readFile(path.join(workDir(id), 'SKILL.md'), 'utf8')
  assert.match(text, /body4/)
  // 技能库里的已安装原版不受草稿改动影响
  const installed = await fs.readFile(path.join(skillsRoot, 'origin-four', 'SKILL.md'), 'utf8')
  assert.match(installed, /body4/)
})

test('drafts stay isolated after publish; republish and rename move only the installed copy', async () => {
  const created = await post('project/create', { skillName: 'iso-demo', displayName: 'Iso' })
  const id = created.value.project.id
  // 新建即隔离：技能库里没有这个名字
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'iso-demo')), (e) => e.code === 'ENOENT')
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: iso-demo\ndescription: one\n---\nONE\n')
  const sync1 = await post('project/sync', { id })
  assert.equal(sync1.value.project.currentVersion, 1)

  const pub1 = await post('publish', { id, skillName: 'iso-demo' })
  assert.equal(pub1.status, 200, JSON.stringify(pub1))
  assert.match(await fs.readFile(path.join(skillsRoot, 'iso-demo', 'SKILL.md'), 'utf8'), /ONE/)
  assert.equal(pub1.value.project.publishedName, 'iso-demo')

  // 发布后继续改草稿：技能库里的已安装版本不动
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: iso-demo\ndescription: two\n---\nTWO\n')
  const sync2 = await post('project/sync', { id })
  assert.equal(sync2.value.project.currentVersion, 2)
  assert.match(await fs.readFile(path.join(skillsRoot, 'iso-demo', 'SKILL.md'), 'utf8'), /ONE/)

  // 同名重发覆盖自己的已安装副本，不算名字冲突
  const pub2 = await post('publish', { id, skillName: 'iso-demo', description: 'two' })
  assert.equal(pub2.status, 200, JSON.stringify(pub2))
  assert.match(await fs.readFile(path.join(skillsRoot, 'iso-demo', 'SKILL.md'), 'utf8'), /TWO/)

  // 改名发布：新名字进库，旧的自有副本被移走
  const pub3 = await post('publish', { id, skillName: 'iso-renamed' })
  assert.equal(pub3.status, 200, JSON.stringify(pub3))
  assert.equal(pub3.value.project.skillName, 'iso-renamed')
  assert.equal(pub3.value.project.publishedName, 'iso-renamed')
  await assert.rejects(() => fs.stat(path.join(skillsRoot, 'iso-demo')), (e) => e.code === 'ENOENT')
  assert.match(await fs.readFile(path.join(skillsRoot, 'iso-renamed', 'SKILL.md'), 'utf8'), /TWO/)

  // 别人的技能目录是冲突，绝不能被覆盖
  await fs.mkdir(path.join(skillsRoot, 'foreign-skill'), { recursive: true })
  await fs.writeFile(path.join(skillsRoot, 'foreign-skill', 'SKILL.md'), 'foreign\n')
  const preview = await post('publish/preview', { id, skillName: 'foreign-skill' })
  assert.equal(preview.value.nameConflict, true)
  const blocked = await post('publish', { id, skillName: 'foreign-skill' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.code, 'name-taken')
  assert.equal(await fs.readFile(path.join(skillsRoot, 'foreign-skill', 'SKILL.md'), 'utf8'), 'foreign\n')
})

test('project/import copies the installed skill into an isolated draft; the library stays untouched while iterating', async () => {
  await fs.mkdir(path.join(skillsRoot, 'iso-import'), { recursive: true })
  await fs.writeFile(path.join(skillsRoot, 'iso-import', 'SKILL.md'), '---\nname: iso-import\ndescription: live\n---\nLIVE\n')
  const imported = await post('project/import', { skillName: 'iso-import' })
  assert.equal(imported.status, 200, JSON.stringify(imported))
  const id = imported.value.project.id
  assert.equal(imported.value.project.publishedName, 'iso-import')
  assert.match(await fs.readFile(path.join(workDir(id), 'SKILL.md'), 'utf8'), /LIVE/)

  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: iso-import\ndescription: draft\n---\nDRAFT\n')
  await post('project/sync', { id })
  // 迭代草稿不影响已安装的原版
  assert.match(await fs.readFile(path.join(skillsRoot, 'iso-import', 'SKILL.md'), 'utf8'), /LIVE/)

  // 删除草稿也不影响已安装的原版
  const del = await post('project/delete', { id })
  assert.equal(del.status, 200)
  assert.match(await fs.readFile(path.join(skillsRoot, 'iso-import', 'SKILL.md'), 'utf8'), /LIVE/)
})

test('publish without GitHub sync: default off, explicit false → skipped, library still installed', async () => {
  const created = await post('project/create', { skillName: 'no-gh-demo', displayName: 'No GH' })
  assert.equal(created.status, 200, JSON.stringify(created))
  const id = created.value.project.id
  await fs.writeFile(path.join(workDir(id), 'SKILL.md'), '---\nname: no-gh-demo\ndescription: 只留本机\n---\n\n# Body\n')
  await post('project/sync', { id })
  const preview = await post('publish/preview', { id })
  assert.equal(preview.value.github.default, false)
  const pub = await post('publish', { id, syncGithub: false })
  assert.equal(pub.status, 200, JSON.stringify(pub))
  assert.equal(pub.value.sync.status, 'skipped')
  assert.ok((await fs.stat(path.join(skillsRoot, 'no-gh-demo', 'SKILL.md'))).isFile())
  // an explicit true still tries GitHub (unconfigured in this test env)
  const created2 = await post('project/create', { skillName: 'gh-demo', displayName: 'GH' })
  const id2 = created2.value.project.id
  await fs.writeFile(path.join(workDir(id2), 'SKILL.md'), '---\nname: gh-demo\ndescription: 要分享\n---\n\n# Body\n')
  await post('project/sync', { id: id2 })
  const pub2 = await post('publish', { id: id2, syncGithub: true })
  assert.equal(pub2.value.sync.status, 'unconfigured')
})

test('publish/preview and publish default to the name + description written in SKILL.md', async () => {
  const created = await post('project/create', { skillName: 'autofill-demo', displayName: 'Auto' })
  assert.equal(created.status, 200, JSON.stringify(created))
  const id = created.value.project.id
  await fs.writeFile(
    path.join(workDir(id), 'SKILL.md'),
    '---\nname: autofill-demo\ndescription: 从 SKILL.md 带来的描述\n---\n\n# Body\n',
  )
  const sync = await post('project/sync', { id })
  assert.equal(sync.status, 200)
  const preview = await post('publish/preview', { id })
  assert.equal(preview.status, 200)
  assert.equal(preview.value.fields.skillName, 'autofill-demo')
  assert.equal(preview.value.fields.description, '从 SKILL.md 带来的描述')

  const pub = await post('publish', { id })
  assert.equal(pub.status, 200, JSON.stringify(pub))
  const text = await fs.readFile(path.join(skillsRoot, 'autofill-demo', 'SKILL.md'), 'utf8')
  assert.match(text, /description: 从 SKILL.md 带来的描述/)
})

test('server cleanup', async () => {
  await new Promise((resolve) => server.close(resolve))
  await fs.rm(tmp, { recursive: true, force: true })
})

