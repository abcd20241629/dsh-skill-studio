import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-index-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const entry = await import('../lib/index.js')

test('plugin entry exports name/inject/apply and registers exact routes with disposers', async () => {
  assert.equal(entry.name, 'skill-studio')
  assert.deepEqual(entry.inject, ['webServer'])
  assert.equal(typeof entry.apply, 'function')

  const registered = []
  const disposed = []
  let effectRun = null
  let webServer = {
    register(route) {
      registered.push(route)
      return () => disposed.push(route.path)
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      return undefined
    },
    inject(deps, fn) {
      assert.deepEqual(deps, ['webServer'])
      const scope = {
        webServer,
        effect(run, label) {
          assert.equal(label, 'skill-studio: bridge routes')
          effectRun = run()
        },
      }
      fn(scope)
    },
  }

  entry.apply(ctx)
  assert.ok(registered.length > 20)
  assert.ok(registered.every((route) => route.kind === 'exact'))
  const apiRoutes = registered.filter((route) => route.path.startsWith('/api/skill-studio/'))
  assert.ok(apiRoutes.length > 20)
  assert.ok(apiRoutes.some((route) => route.path === '/api/skill-studio/project/create'))
  assert.ok(apiRoutes.some((route) => route.path === '/api/skill-studio/round/accept'))
  assert.ok(apiRoutes.some((route) => route.path === '/api/skill-studio/publish'))
  assert.ok(registered.some((route) => route.path === '/skill-studio'))
  assert.ok(registered.some((route) => route.path === '/skill-studio/app.css'))
  assert.ok(registered.some((route) => route.path === '/skill-studio/app.js'))
  assert.ok(registered.every((route) => typeof route.handler === 'function'))

  assert.equal(typeof effectRun, 'function')
  effectRun()
  assert.equal(disposed.length, registered.length)
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
