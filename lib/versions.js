/**
 * Version snapshots: every distinct state of the skill directory is recorded
 * as v1, v2, ... under `<studioHome>/projects/<id>/versions/v<n>/`.
 */
import path from 'node:path'
import { projectDir, projectSkillDir } from './paths.js'
import { hashDir, snapshotDir } from './skill-files.js'
import { saveProject } from './project-store.js'

function nowIso() {
  return new Date().toISOString()
}

/** Highest-numbered version in the project, or null. */
export function latestVersion(project) {
  const list = Array.isArray(project?.versions) ? project.versions : []
  let best = null
  for (const version of list) {
    if (!Number.isFinite(version?.n)) continue
    if (best === null || version.n > best.n) best = version
  }
  return best
}

/**
 * Semver-ish display labels for versions (internal `n` stays the storage key):
 *   - a version that has actually been tried (a round exists for it) takes the
 *     next main number: v1.0, v2.0, ...
 *   - drafts created since then are decimal revisions of that main version:
 *     v1.1, v1.2, ...
 *   - before anything has been tried, drafts are v1.0, v1.1, ...
 * @param {object} project
 * @returns {Record<number, string>} n → label
 */
export function versionLabels(project) {
  const versions = (Array.isArray(project?.versions) ? project.versions : [])
    .filter((version) => Number.isFinite(version?.n))
    .sort((a, b) => a.n - b.n)
  const rounds = Array.isArray(project?.rounds) ? project.rounds : []
  const tried = new Set(rounds.map((round) => round?.version).filter((n) => Number.isFinite(n)))
  const labels = {}
  let main = 0
  let minor = 0
  for (const version of versions) {
    if (tried.has(version.n)) {
      main += 1
      minor = 0
      labels[version.n] = `v${main}.0`
    } else if (main === 0) {
      labels[version.n] = `v1.${minor}`
      minor += 1
    } else {
      minor += 1
      labels[version.n] = `v${main}.${minor}`
    }
  }
  return labels
}

/** Display label for one version number (falls back to vN for unknown n). */
export function versionLabelOf(project, n) {
  const labels = versionLabels(project)
  return labels[n] || `v${n}`
}

/** Directory holding the files of version `n`. */
export function versionSkillDir(project, n) {
  return path.join(projectDir(project.id), 'versions', `v${n}`)
}

/**
 * Snapshot the current skill directory as a new version when its content hash
 * differs from the latest recorded version.
 * @returns the new version record, or null when nothing changed.
 */
export async function recordVersion(project, { changeNote = '', by = 'creator' } = {}) {
  const skillDir = projectSkillDir(project.skillName)
  const hash = await hashDir(skillDir)
  const latest = latestVersion(project)
  if (latest !== null && latest.hash === hash) return null
  const n = (latest?.n ?? 0) + 1
  const dir = versionSkillDir(project, n)
  await snapshotDir(skillDir, dir)
  const version = {
    n,
    hash,
    changeNote: String(changeNote ?? ''),
    by: by === 'manual' || by === 'import' ? by : 'creator',
    createdAt: nowIso(),
  }
  const versions = [...(project.versions ?? []), version]
  const saved = await saveProject({ ...project, versions, currentVersion: n })
  Object.assign(project, saved)
  return version
}

/**
 * Write the files of version `n` back into the live skill directory and
 * record the result as a new version with `note` as its change note.
 * @returns the newly recorded version (or the latest when content already matched)
 */
export async function restoreVersionAsNew(project, n, note = '') {
  const source = versionSkillDir(project, n)
  const skillDir = projectSkillDir(project.skillName)
  await snapshotDir(source, skillDir)
  const recorded = await recordVersion(project, {
    changeNote: note || `恢复自 v${n}`,
    by: 'creator',
  })
  return recorded ?? latestVersion(project)
}
