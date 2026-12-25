import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-inv-'))
process.env.DSH_HOME = path.join(tmp, 'dsh')
process.env.SKILL_STUDIO_HOME = path.join(tmp, 'studio')

const { listLocalSkills, localSkillExists } = await import('../lib/inventory.js')

const skills = path.join(tmp, 'dsh', 'skills')

test('lists dir bundles, flat md files, and non-user extras', async () => {
  await fs.mkdir(path.join(skills, 'alpha-skill'), { recursive: true })
  await fs.writeFile(path.join(skills, 'alpha-skill', 'SKILL.md'), '---\nname: alpha-skill\ndescription: "Alpha 描述"\n---\n\n# A\n')
  await fs.mkdir(path.join(skills, 'beta-skill'), { recursive: true })
  await fs.writeFile(path.join(skills, 'beta-skill', 'SKILL.md'), '---\nname: beta-skill\ndescription: >\n  Beta 描述\n  第二行\n---\n')
  await fs.writeFile(path.join(skills, 'flat-one.md'), '---\nname: flat-one\ndescription: 扁平\n---\n')
  await fs.mkdir(path.join(skills, 'not-a-skill'), { recursive: true })
  await fs.writeFile(path.join(skills, 'not-a-skill', 'notes.txt'), 'x')

  const list = await listLocalSkills([
    { name: 'bundled-x', description: '内置', source: 'bundled' },
    { name: 'alpha-skill', description: 'should be skipped (already user)', source: 'bundled' },
  ])

  const names = list.map((item) => item.name)
  assert.deepEqual(names, ['alpha-skill', 'beta-skill', 'bundled-x', 'flat-one'])
  const alpha = list.find((item) => item.name === 'alpha-skill')
  assert.equal(alpha.writable, true)
  assert.equal(alpha.source, 'user')
  assert.equal(alpha.description, 'Alpha 描述')
  assert.equal(alpha.path, path.join(skills, 'alpha-skill'))

  const beta = list.find((item) => item.name === 'beta-skill')
  assert.equal(beta.description, 'Beta 描述 第二行')

  const flat = list.find((item) => item.name === 'flat-one')
  assert.equal(flat.writable, true)
  assert.equal(flat.path, path.join(skills, 'flat-one.md'))

  const bundled = list.find((item) => item.name === 'bundled-x')
  assert.equal(bundled.writable, false)
  assert.equal(bundled.source, 'bundled')
})

test('localSkillExists', async () => {
  assert.equal(await localSkillExists('alpha-skill'), true)
  assert.equal(await localSkillExists('nope'), false)
  assert.equal(await localSkillExists('../x'), false)
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
