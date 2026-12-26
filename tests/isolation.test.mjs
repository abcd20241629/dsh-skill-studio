import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-iso-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const store = await import('../lib/project-store.js')
const { migrateDrafts } = await import('../lib/isolation.js')
const { librarySkillDir, projectWorkDir } = await import('../lib/paths.js')

async function writeSkill(dir, body) {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: x\ndescription: x\n---\n${body}\n`)
}

test('migrateDrafts moves legacy drafts out of the library and keeps installed copies', async () => {
  // 1) old new-project draft lived directly in the library → move it out
  const draft = await store.createProject({ skillName: 'legacy-draft', displayName: 'Draft' })
  await writeSkill(librarySkillDir('legacy-draft'), 'DRAFT')
  // 2) imported skill: library copy was the original → copy + mark ownership
  const imported = await store.createProject({
    skillName: 'legacy-import',
    displayName: 'Import',
    originType: 'existing',
    originalName: 'legacy-import',
  })
  await writeSkill(librarySkillDir('legacy-import'), 'ORIGINAL')
  // 3) old variant: original shelved in archive, variant draft lived in library → move it
  const variant = await store.createProject({
    skillName: 'legacy-variant',
    displayName: 'Variant',
    originType: 'existing',
    originalName: 'legacy-orig',
  })
  variant.origin.movedOut = true
  await store.saveProject(variant)
  await writeSkill(librarySkillDir('legacy-variant'), 'VARIANT')
  await writeSkill(path.join(tmp, 'studio', 'archive', variant.id, 'legacy-orig'), 'ARCHIVED')
  // 4) published project: library copy is installed → copy (never move)
  const published = await store.createProject({ skillName: 'legacy-published', displayName: 'Pub' })
  await writeSkill(librarySkillDir('legacy-published'), 'PUBLISHED')
  const pubDoc = await store.loadProject(published.id)
  pubDoc.status = 'published'
  pubDoc.currentVersion = 1
  pubDoc.versions = [{ n: 1, hash: 'x', changeNote: '', by: 'creator', createdAt: new Date().toISOString() }]
  await store.saveProject(pubDoc)
  // 5) no library dir, but a version snapshot exists → seed the work dir from it
  const snapshotOnly = await store.createProject({ skillName: 'legacy-snapshot', displayName: 'Snap' })
  await writeSkill(path.join(tmp, 'studio', 'projects', snapshotOnly.id, 'versions', 'v1'), 'SNAPSHOT')
  const snapDoc = await store.loadProject(snapshotOnly.id)
  snapDoc.currentVersion = 1
  snapDoc.versions = [{ n: 1, hash: 'x', changeNote: '', by: 'creator', createdAt: new Date().toISOString() }]
  await store.saveProject(snapDoc)

  await migrateDrafts()

  // draft moved: gone from library, present in project
  await assert.rejects(() => fs.stat(librarySkillDir('legacy-draft')), (e) => e.code === 'ENOENT')
  assert.match(await fs.readFile(path.join(projectWorkDir(draft), 'SKILL.md'), 'utf8'), /DRAFT/)
  assert.equal((await store.loadProject(draft.id)).publishedName, null)

  // imported: library kept + work copy + ownership
  assert.match(await fs.readFile(path.join(librarySkillDir('legacy-import'), 'SKILL.md'), 'utf8'), /ORIGINAL/)
  assert.match(await fs.readFile(path.join(projectWorkDir(imported), 'SKILL.md'), 'utf8'), /ORIGINAL/)
  assert.equal((await store.loadProject(imported.id)).publishedName, 'legacy-import')

  // legacy variant: draft moved out, original archive untouched, variant flag set
  await assert.rejects(() => fs.stat(librarySkillDir('legacy-variant')), (e) => e.code === 'ENOENT')
  assert.match(await fs.readFile(path.join(projectWorkDir(variant), 'SKILL.md'), 'utf8'), /VARIANT/)
  const variantAfter = await store.loadProject(variant.id)
  assert.equal(variantAfter.origin.variant, true)
  assert.match(await fs.readFile(path.join(tmp, 'studio', 'archive', variant.id, 'legacy-orig', 'SKILL.md'), 'utf8'), /ARCHIVED/)

  // published: library kept + work copy + ownership
  assert.match(await fs.readFile(path.join(librarySkillDir('legacy-published'), 'SKILL.md'), 'utf8'), /PUBLISHED/)
  assert.match(await fs.readFile(path.join(projectWorkDir(published), 'SKILL.md'), 'utf8'), /PUBLISHED/)
  assert.equal((await store.loadProject(published.id)).publishedName, 'legacy-published')

  // snapshot-only project seeded from versions/v1
  assert.match(await fs.readFile(path.join(projectWorkDir(snapshotOnly), 'SKILL.md'), 'utf8'), /SNAPSHOT/)

  // second call is a memoized no-op
  await migrateDrafts()
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
