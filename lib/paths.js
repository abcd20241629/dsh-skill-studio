import os from 'node:os'
import path from 'node:path'

/** Resolve the DSH home directory (env.DSH_HOME or ~/.dsh). */
export function dshHome(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (home !== '') return path.resolve(home)
  const userHome = env.USERPROFILE || env.HOME || os.homedir()
  return path.join(userHome, '.dsh')
}

/** Root of the studio's own data. Overridable with SKILL_STUDIO_HOME. */
export function studioHome(env = process.env) {
  const override = typeof env.SKILL_STUDIO_HOME === 'string' ? env.SKILL_STUDIO_HOME.trim() : ''
  if (override !== '') return path.resolve(override)
  return path.join(dshHome(env), 'skill-studio')
}

/** Root of the local skill library (drafts live here directly). */
export function skillsHome(env = process.env) {
  return path.join(dshHome(env), 'skills')
}

/** `<studioHome>/projects/<id>` */
export function projectDir(id) {
  return path.join(studioHome(), 'projects', String(id))
}

/**
 * `<skillsHome>/<skillName>` — the installed skill in the local DSH skill
 * library. Only a publish ever writes here; drafts stay isolated.
 */
export function librarySkillDir(skillName) {
  return path.join(skillsHome(), String(skillName))
}

/** @deprecated use librarySkillDir() for the installed skill or projectWorkDir() for a draft */
export function projectSkillDir(skillName) {
  return librarySkillDir(skillName)
}

/**
 * `<studioHome>/projects/<id>/skill` — the isolated working copy of one
 * project's draft. Everything the creator / file editor writes goes here and
 * never enters the host skill library until `publish`.
 */
export function projectWorkDir(project) {
  const id = typeof project === 'string' ? project : project?.id
  return path.join(projectDir(id), 'skill')
}

/** Archive area for moved-out originals: `<studioHome>/archive/<id>` */
export function archiveDir(id) {
  return path.join(studioHome(), 'archive', String(id))
}

/** Recycle area for deleted drafts: `<studioHome>/_trash/<id>` */
export function trashDir(id) {
  return path.join(studioHome(), '_trash', String(id))
}

/** Settings file: `<studioHome>/settings.json` */
export function settingsFile() {
  return path.join(studioHome(), 'settings.json')
}
