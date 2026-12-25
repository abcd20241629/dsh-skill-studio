import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-store-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const store = await import('../lib/project-store.js')

async function skillDir(name) {
  const dir = path.join(process.env.DSH_HOME, 'skills', name)
  await fs.mkdir(dir, { recursive: true })
  return dir
}

test('createProject rejects bad skill names', async () => {
  await assert.rejects(
    () => store.createProject({ skillName: 'Bad Name', displayName: 'x' }),
    (error) => error.code === 'bad-skill-name',
  )
  await assert.rejects(
    () => store.createProject({ skillName: '../escape', displayName: 'x' }),
    (error) => error.code === 'bad-skill-name',
  )
})

test('createProject -> load -> save -> list -> delete roundtrip', async () => {
  const project = await store.createProject({ skillName: 'alpha-demo', displayName: 'Alpha Demo', description: 'hi' })
  assert.match(project.id, /^st-/)
  assert.equal(project.skillName, 'alpha-demo')
  assert.equal(project.status, 'draft')
  assert.equal(project.currentVersion, 0)
  assert.equal(project.origin.type, 'new')

  const loaded = await store.loadProject(project.id)
  assert.equal(loaded.skillName, 'alpha-demo')

  loaded.displayName = 'Alpha Renamed'
  const saved = await store.saveProject(loaded)
  assert.equal(saved.displayName, 'Alpha Renamed')
  assert.equal((await store.loadProject(project.id)).displayName, 'Alpha Renamed')

  const list = await store.listProjects()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, project.id)

  assert.equal(await store.deleteProject(project.id), true)
  assert.equal(await store.loadProject(project.id), null)
  assert.equal(await store.deleteProject(project.id), false)
  assert.deepEqual(await store.listProjects(), [])
})

test('duplicate skill name is rejected with name-taken', async () => {
  const project = await store.createProject({ skillName: 'dup-demo', displayName: 'Dup' })
  await assert.rejects(
    () => store.createProject({ skillName: 'dup-demo', displayName: 'Dup 2' }),
    (error) => error.code === 'name-taken',
  )
  await store.deleteProject(project.id)
})

test('new project cannot shadow an existing skill directory', async () => {
  await skillDir('existing-on-disk')
  await assert.rejects(
    () => store.createProject({ skillName: 'existing-on-disk', displayName: 'X' }),
    (error) => error.code === 'name-taken',
  )
  // Importing the existing skill is allowed.
  const imported = await store.createProject({
    skillName: 'existing-on-disk',
    displayName: 'Existing',
    originType: 'existing',
    originalName: 'existing-on-disk',
  })
  assert.equal(imported.origin.type, 'existing')
  assert.equal(imported.origin.writable, true)
  await store.deleteProject(imported.id)
})

test('settings roundtrip', async () => {
  const initial = await store.readSettings()
  assert.equal(initial.currentId, null)
  assert.equal(initial.github.repoDir, '')
  const saved = await store.writeSettings({ currentId: 'st-1', github: { repoDir: 'C:/repo' } })
  assert.equal(saved.currentId, 'st-1')
  assert.equal(saved.github.repoDir, 'C:/repo')
  assert.equal(saved.github.enabled, false)
  const read = await store.readSettings()
  assert.deepEqual(read, saved)
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
