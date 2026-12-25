import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import * as sf from '../lib/skill-files.js'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-files-'))
const root = path.join(tmp, 'skill')

test('validateSkillName accepts kebab-case and rejects the rest', () => {
  assert.equal(sf.validateSkillName('my-skill-2'), 'my-skill-2')
  assert.throws(() => sf.validateSkillName('My Skill'), (e) => e.code === 'bad-skill-name')
  assert.throws(() => sf.validateSkillName('a--b'), (e) => e.code === 'bad-skill-name')
  assert.throws(() => sf.validateSkillName(''), (e) => e.code === 'bad-skill-name')
})

test('safeRelPath rejects escapes and absolute paths', () => {
  assert.equal(sf.safeRelPath('scripts/run.py'), 'scripts/run.py')
  assert.equal(sf.safeRelPath('a\\b\\c.md'), 'a/b/c.md')
  assert.equal(sf.safeRelPath('./SKILL.md'), 'SKILL.md')
  assert.throws(() => sf.safeRelPath('../x'), (e) => e.code === 'bad-path')
  assert.throws(() => sf.safeRelPath('a/../../x'), (e) => e.code === 'bad-path')
  assert.throws(() => sf.safeRelPath('/etc/passwd'), (e) => e.code === 'bad-path')
  assert.throws(() => sf.safeRelPath('C:\\Windows\\x'), (e) => e.code === 'bad-path')
  assert.throws(() => sf.safeRelPath(''), (e) => e.code === 'bad-path')
})

test('tree, read/write text, copy, snapshot, hash, diff', async () => {
  await fs.mkdir(path.join(root, 'scripts'), { recursive: true })
  await sf.writeText(path.join(root, 'SKILL.md'), '---\nname: demo\ndescription: hi\n---\n\n# Demo\n')
  await sf.writeText(path.join(root, 'scripts', 'run.py'), 'print(1)\n')
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
  await sf.writeText(path.join(root, 'node_modules', 'ignored.js'), 'x')

  const tree = await sf.readTree(root)
  assert.deepEqual(tree.map((e) => e.path), ['SKILL.md', 'scripts/run.py'])
  assert.equal(sf.readText ? true : true, true)
  assert.match(await sf.readText(path.join(root, 'SKILL.md')), /# Demo/)
  assert.equal(await sf.readText(path.join(root, 'SKILL.md'), 3), '---')

  const hash1 = await sf.hashDir(root)
  const copy = path.join(tmp, 'copy')
  await sf.copyDir(root, copy)
  assert.equal(await sf.hashDir(copy), hash1)

  // change one file, add one, remove one
  await sf.writeText(path.join(root, 'scripts', 'run.py'), 'print(2)\n')
  await sf.writeText(path.join(root, 'notes.txt'), 'n')
  await sf.removeFile(path.join(root, 'SKILL.md'))
  const diff = await sf.diffStat(copy, root)
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.equal(diff.changed, 1)
  assert.deepEqual(diff.addedFiles, ['notes.txt'])
  assert.deepEqual(diff.changedFiles, ['scripts/run.py'])

  // snapshot replaces destination completely
  const snap = path.join(tmp, 'snap')
  await sf.snapshotDir(root, snap)
  assert.equal(await sf.hashDir(snap), await sf.hashDir(root))
  await sf.removeFile(path.join(root, 'notes.txt'))
  await sf.snapshotDir(root, snap)
  await assert.rejects(() => fs.access(path.join(snap, 'notes.txt')))
})

test('ensureSkillDir creates under SKILLS home', async () => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(tmp, 'dsh')
  try {
    const dir = await sf.ensureSkillDir('new-demo')
    assert.equal(dir, path.join(tmp, 'dsh', 'skills', 'new-demo'))
    assert.ok((await fs.stat(dir)).isDirectory())
    await assert.rejects(() => sf.ensureSkillDir('Bad Name'), (e) => e.code === 'bad-skill-name')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

test('frontmatter parse (quoted, folded, block) and field rewrite', () => {
  const text = [
    '---',
    'name: demo',
    'description: >',
    '  line one',
    '  line two',
    '',
    '  new para',
    'metadata:',
    '  version: "1"',
    '---',
    '',
    '# Body',
    '',
  ].join('\n')
  const parsed = sf.parseFrontmatter(text)
  assert.equal(parsed.hasFrontmatter, true)
  assert.equal(parsed.data.name, 'demo')
  assert.equal(parsed.data.description, 'line one line two\nnew para')
  assert.match(parsed.body, /# Body/)

  const updated = sf.setFrontmatterField(text, { description: '新描述：带冒号' })
  const reparsed = sf.parseFrontmatter(updated)
  assert.equal(reparsed.data.description, '新描述：带冒号')
  assert.equal(reparsed.data.name, 'demo')
  assert.match(reparsed.body, /# Body/)
  assert.match(updated, /metadata:\n  version: "1"/)

  const noFm = sf.setFrontmatterField('# Just body\n', { name: 'plain', description: 'd' })
  assert.equal(sf.parseFrontmatter(noFm).data.name, 'plain')
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
