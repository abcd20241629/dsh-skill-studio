import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { syncPublished } from '../lib/github.js'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-gh-'))

function run(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
}

test('syncPublished → unconfigured without repoDir', async () => {
  const res = await syncPublished({ settings: { github: {} }, skillName: 'a', sourceDir: tmp })
  assert.equal(res.status, 'unconfigured')
})

test('syncPublished pushes upsert and delete to a bare remote', async () => {
  const remote = path.join(tmp, 'remote.git')
  const repo = path.join(tmp, 'repo')
  const clone = path.join(tmp, 'clone')
  const skill = path.join(tmp, 'source-skill')
  execFileSync('git', ['init', '--bare', remote])
  execFileSync('git', ['clone', remote, repo])
  run(repo, ['config', 'user.email', 't@t'])
  run(repo, ['config', 'user.name', 't'])
  await fs.writeFile(path.join(repo, 'README.md'), '# skill library\n')
  run(repo, ['add', '-A'])
  run(repo, ['commit', '-m', 'init'])
  run(repo, ['push', '-u', 'origin', 'HEAD'])

  await fs.mkdir(path.join(skill, 'scripts'), { recursive: true })
  await fs.writeFile(path.join(skill, 'SKILL.md'), '---\nname: gh-demo\ndescription: demo\n---\n')
  await fs.writeFile(path.join(skill, 'scripts', 'run.py'), 'print(1)\n')

  const settings = { github: { repoDir: repo, enabled: true } }
  const first = await syncPublished({
    settings,
    skillName: 'gh-demo',
    sourceDir: skill,
    commitMessage: 'publish gh-demo v1',
  })
  assert.equal(first.status, 'synced', first.detail)

  // Windows git may check out CRLF depending on core.autocrlf; compare content modulo line endings.
  const norm = (text) => text.replace(/\r\n/g, '\n')
  execFileSync('git', ['clone', remote, clone])
  assert.equal(norm(await fs.readFile(path.join(clone, 'gh-demo', 'SKILL.md'), 'utf8')), '---\nname: gh-demo\ndescription: demo\n---\n')
  assert.equal(norm(await fs.readFile(path.join(clone, 'gh-demo', 'scripts', 'run.py'), 'utf8')), 'print(1)\n')
  const log = run(clone, ['log', '-1', '--pretty=%s']).trim()
  assert.equal(log, 'publish gh-demo v1')

  // unchanged re-sync is a no-op
  const second = await syncPublished({ settings, skillName: 'gh-demo', sourceDir: skill })
  assert.equal(second.status, 'synced')

  // delete removes it upstream
  const removed = await syncPublished({ settings, skillName: 'gh-demo', action: 'delete' })
  assert.equal(removed.status, 'synced', removed.detail)
  await fs.rm(clone, { recursive: true, force: true })
  execFileSync('git', ['clone', remote, clone])
  await assert.rejects(() => fs.access(path.join(clone, 'gh-demo')))
})

test('failure to push reports failed but does not throw', async () => {
  const repo = path.join(tmp, 'repo-noremote')
  const skill = path.join(tmp, 'source-skill2')
  execFileSync('git', ['init', repo])
  run(repo, ['config', 'user.email', 't@t'])
  run(repo, ['config', 'user.name', 't'])
  await fs.writeFile(path.join(repo, 'README.md'), 'x')
  run(repo, ['add', '-A'])
  run(repo, ['commit', '-m', 'init'])
  await fs.mkdir(skill, { recursive: true })
  await fs.writeFile(path.join(skill, 'SKILL.md'), 'x')
  const res = await syncPublished({ settings: { github: { repoDir: repo } }, skillName: 'x-skill', sourceDir: skill, commitMessage: 'c' })
  assert.equal(res.status, 'failed')
  assert.match(res.detail, /push 失败|仓库|git/)
  // missing repo dir → failed, not throw
  const missing = await syncPublished({ settings: { github: { repoDir: path.join(tmp, 'nope') } }, skillName: 'x', sourceDir: skill })
  assert.equal(missing.status, 'failed')
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
