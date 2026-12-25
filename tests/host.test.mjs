import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-host-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const { createHost } = await import('../lib/host.js')

function textBlock(text) {
  return [{ type: 'text', text }]
}

function makeCtx(overrides = {}) {
  const prompts = []
  const injected = []
  const selectedModels = []
  const records = new Map()
  const live = new Map()
  const liveAgents = new Map()
  let counter = 0

  const sessionController = {
    async create(req) {
      const id = `s-${++counter}`
      const record = { id, cwd: req.cwd, events: [] }
      records.set(id, record)
      // ctx.sessions.get(id) exposes the live Session (snapshotEvents()).
      live.set(id, { snapshotEvents: () => [...record.events] })
      liveAgents.set(id, {
        inject(message) {
          injected.push({ id, message })
          record.events.push({ type: 'user/message', seq: record.events.length, data: message })
        },
        async whenIdle() {},
      })
      return { sessionId: id }
    },
    async prompt(req, signal) {
      prompts.push({ req, signal })
      const record = records.get(req.sessionId)
      if (!record) throw Object.assign(new Error('no session'), { code: 'session-not-found' })
      record.events.push({
        type: 'user/message',
        seq: record.events.length,
        data: { role: 'user', content: req.content, source: { kind: 'user' } },
      })
      record.events.push({
        type: 'assistant/message',
        seq: record.events.length,
        data: { message: { role: 'assistant', content: textBlock(`回声:${req.content[0].text}`) } },
      })
      return { accepted: true }
    },
    async selectModel(request) {
      selectedModels.push(request)
      return { selected: { provider: request.provider, model: request.model } }
    },
    async inspect(sessionId) {
      if (records.has(sessionId)) throw new Error('inspect should not be used for live sessions')
      return {
        sessionId,
        events: [
          { type: 'user/message', seq: 0, data: { role: 'user', content: textBlock('cold'), source: { kind: 'user' } } },
        ],
      }
    },
  }

  const services = {
    sessionController,
    sessions: {
      get(id) {
        return live.get(id)
      },
    },
    agents: {
      get(id) {
        return liveAgents.get(id)
      },
    },
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '{"verdicts":' }
        yield { type: 'text-delta', index: 0, text: '[{"id":"s1","result":"pass","evidence":"ok"}]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    agentDefaultModel: {
      currentSelection() {
        return { provider: 'deepseek', model: 'deepseek-chat' }
      },
    },
    skills: {
      async list() {
        return [{ name: 'bundled-a', description: 'A', source: 'bundled', path: '/x' }]
      },
    },
  }

  const ctx = {
    get(name) {
      return overrides[name] !== undefined ? overrides[name] : services[name]
    },
  }
  return { ctx, prompts, injected, selectedModels, records, services }
}

test('createHost: createSession / prompt returns last assistant text / inject / readEvents', async () => {
  const { ctx, prompts, injected, records } = makeCtx()
  const host = createHost(ctx)

  const id = await host.createSession('/tmp/work')
  assert.match(id, /^s-/)
  assert.equal(records.get(id).cwd, '/tmp/work')

  assert.equal(await host.inject(id, '须知'), true)
  assert.equal(injected.length, 1)
  assert.equal(injected[0].message.source.kind, 'plugin:dsh-skill-studio')
  assert.equal(injected[0].message.role, 'user')

  const reply = await host.prompt(id, '你好')
  assert.equal(reply, '回声:你好')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].req.sessionId, id)
  assert.equal(prompts[0].req.mode, 'queue')
  assert.match(prompts[0].req.requestId, /^studio-/)
  assert.equal(prompts[0].req.content[0].text, '你好')
  assert.ok(prompts[0].signal instanceof AbortSignal)

  const events = await host.readEvents(id)
  assert.ok(events.length >= 3)
  await host.send(id, '再一句')
  assert.equal(prompts.length, 2)
})

test('createHost: readEvents falls back to sessionController.inspect when cold', async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx)
  const events = await host.readEvents('unknown-session')
  assert.equal(events[0].data.content[0].text, 'cold')
})

test('createHost: missing sessionController surfaces no-session-controller', async () => {
  const { ctx } = makeCtx({ sessionController: null })
  const host = createHost(ctx)
  await assert.rejects(() => host.createSession(), (e) => e.code === 'no-session-controller')
  await assert.rejects(() => host.prompt('x', 'y'), (e) => e.code === 'no-session-controller')
})

test('createHost: llmOnce accumulates text-delta, uses default route, handles failure finish', async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx)
  const text = await host.llmOnce({ system: 'sys', prompt: 'p' })
  assert.equal(text, '{"verdicts":[{"id":"s1","result":"pass","evidence":"ok"}]}')

  // role settings override the route; an error finish becomes llm-failed
  await fs.mkdir(path.join(tmp, 'studio'), { recursive: true })
  await fs.writeFile(
    path.join(tmp, 'studio', 'settings.json'),
    JSON.stringify({ roles: { auditor: { provider: 'p2', model: 'm2', reasoningEffort: 'high' } } }),
  )
  let captured
  const { ctx: ctx2 } = makeCtx({
    llm: {
      async *stream(options) {
        captured = options
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'E' } } }
      },
    },
  })
  const host2 = createHost(ctx2)
  await assert.rejects(() => host2.llmOnce({ system: 's', prompt: 'p' }), (e) => e.code === 'llm-failed')
  assert.equal(captured.provider, 'p2')
  assert.equal(captured.model, 'm2')
  assert.equal(captured.reasoningEffort, 'high')
  assert.equal(captured.system, 's')
  assert.equal(captured.messages[0].role, 'user')
  assert.equal(captured.maxTokens, 8192)
  await fs.rm(path.join(tmp, 'studio', 'settings.json'), { force: true })
})

test('createHost: llmOnce retries without reasoningEffort when the budget was spent on reasoning', async () => {
  await fs.mkdir(path.join(tmp, 'studio'), { recursive: true })
  await fs.writeFile(
    path.join(tmp, 'studio', 'settings.json'),
    JSON.stringify({ roles: { auditor: { provider: 'p', model: 'm', reasoningEffort: 'high' } } }),
  )
  const calls = []
  const { ctx } = makeCtx({
    llm: {
      async *stream(options) {
        calls.push(options)
        if (options.reasoningEffort) {
          yield { type: 'reasoning-delta', index: 0, text: '想'.repeat(50) }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        } else {
          yield { type: 'text-delta', index: 0, text: '{"verdicts":[]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      },
    },
  })
  const host = createHost(ctx)
  const text = await host.llmOnce({ system: 's', prompt: 'p' })
  assert.equal(text, '{"verdicts":[]}')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].reasoningEffort, 'high')
  assert.equal(calls[1].reasoningEffort, undefined)
  await fs.rm(path.join(tmp, 'studio', 'settings.json'), { force: true })
})

test('createHost: llmOnce reports finish/reasoning diagnostics when no text ever arrives', async () => {
  const { ctx } = makeCtx({
    llm: {
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: '想' }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 12 } }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    },
  })
  const host = createHost(ctx)
  await assert.rejects(
    () => host.llmOnce({ system: 's', prompt: 'p' }),
    (e) => e.code === 'llm-failed' && /max-tokens/.test(e.message),
  )
})

test('createHost: createSession applies the selected role model', async () => {
  await fs.mkdir(path.join(tmp, 'studio'), { recursive: true })
  await fs.writeFile(
    path.join(tmp, 'studio', 'settings.json'),
    JSON.stringify({
      roles: {
        creator: { provider: 'p-creator', model: 'm-creator', reasoningEffort: 'high' },
        tester: { provider: 'p-tester', model: 'm-tester' },
      },
    }),
  )
  const { ctx, selectedModels } = makeCtx()
  const host = createHost(ctx)

  await host.createSession('/tmp/w', 'creator')
  await host.createSession('/tmp/w', 'tester')
  await host.createSession('/tmp/w')

  assert.equal(selectedModels.length, 2)
  assert.equal(selectedModels[0].provider, 'p-creator')
  assert.equal(selectedModels[0].model, 'm-creator')
  assert.equal(selectedModels[0].reasoningEffort, 'high')
  assert.equal(selectedModels[1].provider, 'p-tester')
  assert.equal(selectedModels[1].model, 'm-tester')
  await fs.rm(path.join(tmp, 'studio', 'settings.json'), { force: true })
})

test('createHost: readSkill reads a definition by name and tolerates absence', async () => {
  const { ctx } = makeCtx({
    skills: {
      async list() {
        return []
      },
      async get(name) {
        if (name !== 'bundled-a') return undefined
        return { name: 'bundled-a', description: 'A', content: '# A\nbody' }
      },
    },
  })
  const host = createHost(ctx)
  const def = await host.readSkill('bundled-a')
  assert.deepEqual(def, { name: 'bundled-a', description: 'A', content: '# A\nbody' })
  assert.equal(await host.readSkill('nope'), null)
})

test('createHost: listSkills maps summaries, missing service → []', async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx)
  assert.deepEqual(await host.listSkills(), [{ name: 'bundled-a', description: 'A', source: 'bundled', path: '/x' }])
  const host2 = createHost(makeCtx({ skills: null }).ctx)
  assert.deepEqual(await host2.listSkills(), [])
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
