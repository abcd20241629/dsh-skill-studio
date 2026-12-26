/**
 * Project store for skill 创造台.
 *
 * Every studio project lives at `<studioHome>/projects/<id>/`:
 *   studio.json     project metadata, versions list, standard, rounds
 *   standard.json   creator-written standard items (shared with the creator)
 *   reports/        audit reports, one JSON per accepted round
 *   rounds/         transcript snapshots
 *   versions/       per-version copies of the skill directory
 *
 * Settings live at `<studioHome>/settings.json`.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { projectDir, settingsFile, skillsHome, studioHome } from './paths.js'

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function nowIso() {
  return new Date().toISOString()
}

function newId() {
  return `st-${Date.now().toString(36)}${randomBytes(3).toString('hex')}`
}

/** Assert a skill directory name is kebab-case; throws code 'bad-skill-name'. */
export function validateSkillName(name) {
  const value = String(name ?? '')
  if (!SKILL_NAME_RE.test(value)) {
    throw Object.assign(new Error(`invalid skill name: ${JSON.stringify(value)}`), { code: 'bad-skill-name' })
  }
  return value
}

async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function readJson(file) {
  try {
    const raw = await fs.readFile(file, 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fs.rename(tmp, file)
}

function studioFile(id) {
  return path.join(projectDir(id), 'studio.json')
}

/** List all projects, newest updated first. */
export async function listProjects() {
  const root = path.join(studioHome(), 'projects')
  let entries = []
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  const projects = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      const project = await loadProject(entry.name)
      if (project !== null) projects.push(project)
    } catch {
      // A broken project directory must not hide the rest of the list.
    }
  }
  projects.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  return projects
}

/** Load one project by id, or null when missing. */
export async function loadProject(id) {
  if (typeof id !== 'string' || id === '') return null
  const doc = await readJson(studioFile(id))
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return null
  return normalizeProject(doc, id)
}

function normalizeProject(doc, id) {
  const skillName = String(doc.skillName ?? id)
  const published = doc.status === 'published'
  return {
    id,
    skillName,
    displayName: String(doc.displayName ?? doc.skillName ?? id),
    description: String(doc.description ?? ''),
    status: published ? 'published' : 'draft',
    origin: {
      type: doc.origin?.type === 'existing' ? 'existing' : 'new',
      sourcePath: doc.origin?.sourcePath ?? null,
      originalName: doc.origin?.originalName ?? null,
      writable: doc.origin?.writable !== false,
      movedOut: doc.origin?.movedOut === true,
      variant: doc.origin?.variant === true,
    },
    creatorSessionId: doc.creatorSessionId ?? null,
    testSessionId: doc.testSessionId ?? null,
    currentVersion: Number.isFinite(doc.currentVersion) ? doc.currentVersion : 0,
    publishedVersion: Number.isFinite(doc.publishedVersion) ? doc.publishedVersion : null,
    // Name of the installed copy in the local skill library that belongs to
    // this project (null until something was published / imported).
    publishedName: typeof doc.publishedName === 'string' && doc.publishedName !== ''
      ? doc.publishedName
      : (published ? skillName : null),
    versions: Array.isArray(doc.versions) ? doc.versions : [],
    standard: {
      revision: Number.isFinite(doc.standard?.revision) ? doc.standard.revision : 0,
      items: Array.isArray(doc.standard?.items) ? doc.standard.items : [],
      updatedAt: doc.standard?.updatedAt ?? null,
      history: Array.isArray(doc.standard?.history) ? doc.standard.history : [],
    },
    rounds: Array.isArray(doc.rounds) ? doc.rounds : [],
    createdAt: doc.createdAt ?? nowIso(),
    updatedAt: doc.updatedAt ?? doc.createdAt ?? nowIso(),
  }
}

/** Persist one project; stamps updatedAt. */
export async function saveProject(project) {
  if (!project || typeof project !== 'object' || typeof project.id !== 'string' || project.id === '') {
    throw Object.assign(new Error('project with id is required'), { code: 'bad-project' })
  }
  const next = normalizeProject(project, project.id)
  next.createdAt = project.createdAt ?? next.createdAt
  next.updatedAt = nowIso()
  await writeJson(studioFile(project.id), next)
  // Return a copy so callers can keep using their object without surprises.
  return next
}

/**
 * Create a draft project for a brand-new or existing skill.
 * Rejects duplicate names with code 'name-taken' (a project with that skillName
 * already exists, or — for a brand-new skill — the skill directory already exists).
 */
export async function createProject({
  skillName,
  displayName,
  description = '',
  originType = 'new',
  originalName = null,
  sourcePath = null,
} = {}) {
  const name = validateSkillName(skillName)
  const existing = await listProjects()
  if (existing.some((p) => p.skillName === name)) {
    throw Object.assign(new Error(`skill name already has a project: ${name}`), { code: 'name-taken' })
  }
  if (originType !== 'existing' && (await exists(path.join(skillsHome(), name)))) {
    throw Object.assign(new Error(`skill directory already exists: ${name}`), { code: 'name-taken' })
  }
  const id = newId()
  const at = nowIso()
  const project = {
    id,
    skillName: name,
    displayName: String(displayName ?? '').trim() || name,
    description: String(description ?? ''),
    status: 'draft',
    origin: {
      type: originType === 'existing' ? 'existing' : 'new',
      sourcePath,
      originalName: originalName ?? (originType === 'existing' ? name : null),
      writable: true,
      movedOut: false,
      variant: false,
    },
    creatorSessionId: null,
    testSessionId: null,
    currentVersion: 0,
    publishedVersion: null,
    publishedName: null,
    versions: [],
    standard: { revision: 0, items: [], updatedAt: null, history: [] },
    rounds: [],
    createdAt: at,
    updatedAt: at,
  }
  await fs.mkdir(projectDir(id), { recursive: true })
  await writeJson(studioFile(id), project)
  return normalizeProject(project, id)
}

/** Delete a project's own studio data (never touches the skill directory). */
export async function deleteProject(id) {
  if (typeof id !== 'string' || id === '') return false
  if (await loadProject(id) === null) return false
  await fs.rm(projectDir(id), { recursive: true, force: true })
  return true
}

// ── settings ──────────────────────────────────────────────────────────────

const DEFAULT_SETTINGS = {
  currentId: null,
  github: { repoDir: '', enabled: false },
  roles: { creator: null, auditor: null, tester: null },
}

export async function readSettings() {
  const doc = await readJson(settingsFile())
  const base = doc !== null && typeof doc === 'object' && !Array.isArray(doc) ? doc : {}
  return {
    currentId: base.currentId ?? DEFAULT_SETTINGS.currentId,
    github: { ...DEFAULT_SETTINGS.github, ...(base.github ?? {}) },
    roles: { ...DEFAULT_SETTINGS.roles, ...(base.roles ?? {}) },
  }
}

export async function writeSettings(patch = {}) {
  const current = await readSettings()
  const next = {
    currentId: patch.currentId !== undefined ? patch.currentId : current.currentId,
    github: { ...current.github, ...(patch.github ?? {}) },
    roles: { ...current.roles, ...(patch.roles ?? {}) },
  }
  await writeJson(settingsFile(), next)
  return next
}

export async function readJsonFile(file) {
  return readJson(file)
}

export async function writeJsonFile(file, value) {
  return writeJson(file, value)
}
