/**
 * Draft isolation: a project's working copy lives in `<project>/skill`, never
 * in the DSH skill library. Only `publish` copies it into `<DSH_HOME>/skills`.
 *
 * `migrateDrafts()` upgrades projects created by older versions of the plugin
 * (whose drafts lived directly in the skill library) on first use.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { librarySkillDir, projectWorkDir, skillsHome } from './paths.js'
import { copyDir } from './skill-files.js'
import { listProjects, saveProject } from './project-store.js'
import { latestVersion, versionSkillDir } from './versions.js'

async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** Create the isolated draft directory; seed it from the latest snapshot when missing. */
export async function ensureWorkDir(project) {
  const work = projectWorkDir(project)
  if (await exists(work)) return work
  const latest = latestVersion(project)
  if (latest !== null) {
    await copyDir(versionSkillDir(project, latest.n), work)
  } else {
    await fs.mkdir(work, { recursive: true })
  }
  return work
}

/** Copy `src` into the draft dir, or move it there when `mode` is 'move'. */
async function moveOrCopy(src, dst, mode) {
  await fs.mkdir(path.dirname(dst), { recursive: true })
  if (mode === 'move') {
    try {
      await fs.rename(src, dst)
      return
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error
    }
  }
  await copyDir(src, dst)
  if (mode === 'move') await fs.rm(src, { recursive: true, force: true })
}

/**
 * Publish = replace the installed copy in the local skill library with the
 * isolated draft. Copy into a staging dir first so a failed copy never leaves
 * a half-written skill in the library.
 */
export async function installToLibrary(sourceDir, name) {
  const parent = skillsHome()
  const target = librarySkillDir(name)
  const staging = path.join(parent, `.studio-install-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  await fs.mkdir(parent, { recursive: true })
  try {
    await copyDir(sourceDir, staging)
    await fs.rm(target, { recursive: true, force: true })
    await fs.rename(staging, target)
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  return target
}

/** Remove an installed copy from the skill library (used when a project is renamed). */
export async function removeFromLibrary(name) {
  await fs.rm(librarySkillDir(name), { recursive: true, force: true })
}

let migration = null

/**
 * Move legacy drafts out of the skill library into their project's `skill/`
 * dir. Memoized; a failed run is retried on the next call.
 */
export function migrateDrafts() {
  if (migration === null) {
    migration = runMigration().catch((error) => {
      migration = null
      throw error
    })
  }
  return migration
}

async function runMigration() {
  const projects = await listProjects()
  for (const project of projects) {
    const work = projectWorkDir(project)
    let changed = false
    if (!(await exists(work))) {
      const lib = librarySkillDir(project.skillName)
      if (await exists(lib)) {
        // Legacy drafts edited the library dir in place. An installed copy
        // (published, or the original of an imported skill) stays in the
        // library and is copied; a pure draft is moved out of it.
        const legacyVariant = project.origin?.movedOut === true
        const keepLibrary = project.status === 'published'
          || (project.origin?.type === 'existing' && !legacyVariant)
        await moveOrCopy(lib, work, keepLibrary ? 'copy' : 'move')
        if (keepLibrary && project.publishedName === null) {
          project.publishedName = project.skillName
          changed = true
        }
      } else {
        const latest = latestVersion(project)
        if (latest !== null) await copyDir(versionSkillDir(project, latest.n), work)
        else await fs.mkdir(work, { recursive: true })
      }
    }
    // Legacy variants kept the original in the archive while they iterated.
    if (project.origin?.movedOut === true && project.origin.variant !== true) {
      project.origin.variant = true
      changed = true
    }
    if (changed) await saveProject(project)
  }
}
