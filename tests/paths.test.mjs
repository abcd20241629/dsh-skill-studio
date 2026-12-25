import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { dshHome, skillsHome, studioHome, projectDir, projectSkillDir, archiveDir } from '../lib/paths.js'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-paths-'))

test('DSH_HOME / SKILL_STUDIO_HOME override the roots', async () => {
  const dsh = path.join(tmp, 'dsh')
  const studio = path.join(tmp, 'studio')
  const env = { DSH_HOME: dsh, SKILL_STUDIO_HOME: studio }
  assert.equal(dshHome(env), path.resolve(dsh))
  assert.equal(skillsHome(env), path.join(dsh, 'skills'))
  assert.equal(studioHome(env), path.resolve(studio))

  const saved = { dsh: process.env.DSH_HOME, studio: process.env.SKILL_STUDIO_HOME }
  try {
    process.env.DSH_HOME = dsh
    process.env.SKILL_STUDIO_HOME = studio
    assert.equal(projectDir('st-1'), path.join(studio, 'projects', 'st-1'))
    assert.equal(projectSkillDir('my-skill'), path.join(dsh, 'skills', 'my-skill'))
    assert.equal(archiveDir('st-1'), path.join(studio, 'archive', 'st-1'))
  } finally {
    if (saved.dsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.dsh
    if (saved.studio === undefined) delete process.env.SKILL_STUDIO_HOME
    else process.env.SKILL_STUDIO_HOME = saved.studio
  }
})

test('studioHome defaults to $DSH_HOME/skill-studio', () => {
  const dsh = path.join(tmp, 'dsh2')
  const savedStudio = process.env.SKILL_STUDIO_HOME
  const savedDsh = process.env.DSH_HOME
  try {
    delete process.env.SKILL_STUDIO_HOME
    process.env.DSH_HOME = dsh
    assert.equal(studioHome(), path.join(path.resolve(dsh), 'skill-studio'))
    assert.equal(skillsHome(), path.join(path.resolve(dsh), 'skills'))
  } finally {
    if (savedStudio === undefined) delete process.env.SKILL_STUDIO_HOME
    else process.env.SKILL_STUDIO_HOME = savedStudio
    if (savedDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedDsh
  }
})

test('cleanup', async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})
