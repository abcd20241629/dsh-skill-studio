import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-ver-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const store = await import('../lib/project-store.js')
const versions = await import('../lib/versions.js')
const sf = await import('../lib/skill-files.js')
const { projectWorkDir } = await import('../lib/paths.js')

test('recordVersion: same content → null, changed content → v2, restore → v3', async () => {
  const project = await store.createProject({ skillName: 'ver-demo', displayName: 'Ver' })
  const dir = projectWorkDir(project)
  await fs.mkdir(dir, { recursive: true })
  await sf.writeText(path.join(dir, 'SKILL.md'), 'v1 content\n')

  const v1 = await versions.recordVersion(project, { changeNote: '初版', by: 'creator' })
  assert.equal(v1.n, 1)
  assert.equal(project.currentVersion, 1)
  assert.equal(project.versions.length, 1)

  const again = await versions.recordVersion(project, { changeNote: 'noop', by: 'creator' })
  assert.equal(again, null)
  assert.equal(project.versions.length, 1)

  await sf.writeText(path.join(dir, 'SKILL.md'), 'v2 content\n')
  const v2 = await versions.recordVersion(project, { changeNote: '改一版', by: 'creator' })
  assert.equal(v2.n, 2)
  assert.equal(project.currentVersion, 2)
  assert.equal(versions.latestVersion(project).n, 2)

  // snapshot only contains skill files; standard.json must never appear there
  const snapFiles = await sf.readTree(versions.versionSkillDir(project, 2))
  assert.deepEqual(snapFiles.map((e) => e.path), ['SKILL.md'])

  const restored = await versions.restoreVersionAsNew(project, 1, '回退')
  assert.equal(restored.n, 3)
  assert.equal(await sf.readText(path.join(dir, 'SKILL.md')), 'v1 content\n')
  assert.equal(project.currentVersion, 3)
  assert.equal(restored.changeNote, '回退')
})

test('reload from disk keeps versions', async () => {
  const list = await store.listProjects()
  const found = list.find((p) => p.skillName === 'ver-demo')
  assert.ok(found)
  assert.equal(found.versions.length, 3)
  assert.equal(found.currentVersion, 3)
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
