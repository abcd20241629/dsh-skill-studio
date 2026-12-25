import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const cli = path.join(here, '..', 'scripts', 'studio.mjs')

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-cli-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const { makeRoutes } = await import('../lib/http.js')

const host = {
  async createSession() { return 'sess-cli' },
  async inject() {},
  async send() {},
  async prompt() { return 'ok' },
  async readEvents() { return [] },
  async llmOnce() { return '{"verdicts":[],"notes":""}' },
  async listSkills() { return [] },
}
const routes = makeRoutes(host)
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const route = routes.find((r) => r.path === url.pathname)
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'not-found' }))
    return
  }
  route.handler(req, res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

function runCli(args, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [cli, ...args], { env: { ...process.env, STUDIO_BASE: base }, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
    })
    if (input !== undefined) {
      child.stdin.write(input)
      child.stdin.end()
    }
  })
}

test('studio.mjs state → JSON envelope', async () => {
  const out = await runCli(['state'])
  assert.equal(out.code, 0, out.stderr)
  const parsed = JSON.parse(out.stdout)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.value.projects, [])
})

test('studio.mjs project/create with inline JSON and stdin body', async () => {
  const created = await runCli(['project/create', JSON.stringify({ skillName: 'cli-demo', displayName: 'CLI Demo' })])
  assert.equal(created.code, 0, created.stderr)
  const id = JSON.parse(created.stdout).value.project.id
  const got = await runCli(['project/get', '-'], JSON.stringify({ id }))
  assert.equal(got.code, 0, got.stderr)
  assert.equal(JSON.parse(got.stdout).value.project.skillName, 'cli-demo')

  const named = await runCli(['project/delete', '-'], JSON.stringify({ id }))
  assert.equal(named.code, 0)
  assert.equal(JSON.parse(named.stdout).value.deleted, true)
})

test('studio.mjs reports non-zero exit on error envelope', async () => {
  const out = await runCli(['project/get', JSON.stringify({ id: 'missing' })])
  assert.notEqual(out.code, 0)
  const parsed = JSON.parse(out.stdout)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, 'not-found')
})

test('cleanup', async () => {
  await new Promise((resolve) => server.close(resolve))
  await fs.rm(tmp, { recursive: true, force: true })
})
