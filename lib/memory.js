/**
 * Creator memory (可成长性): global (cross-project) + per-project entries.
 *
 * Stored as `{ entries:[{ id, text, createdAt, updatedAt, source }] }`:
 *   $SKILL_STUDIO_HOME/memory.json
 *   <projectDir>/memory.json
 * Legacy memory.md (bullets) is migrated on read when the JSON file is absent.
 * The creator's notice embeds the full text of both scopes at session start.
 */
import { promises as fs } from 'node:fs'
import fsSync from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { projectDir, studioHome } from './paths.js'

const MAX_ENTRIES = 100
const MAX_TEXT = 200

function nowIso() {
  return new Date().toISOString()
}

function newId() {
  return `m-${Date.now().toString(36)}${randomBytes(2).toString('hex')}`
}

export function globalMemoryFile() {
  return path.join(studioHome(), 'memory.json')
}

export function globalMemoryMd() {
  return path.join(studioHome(), 'memory.md')
}

export function projectMemoryFile(project) {
  return path.join(projectDir(project.id), 'memory.json')
}

export function projectMemoryMd(project) {
  return path.join(projectDir(project.id), 'memory.md')
}

function fileFor(scope, project) {
  return scope === 'project' ? projectMemoryFile(project) : globalMemoryFile()
}

function mdFor(scope, project) {
  return scope === 'project' ? projectMemoryMd(project) : globalMemoryMd()
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const text = String(raw.text ?? '').trim()
  if (text === '') return null
  return {
    id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : newId(),
    text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text,
    createdAt: raw.createdAt ?? nowIso(),
    updatedAt: raw.updatedAt ?? raw.createdAt ?? nowIso(),
    source: typeof raw.source === 'string' ? raw.source : 'user',
  }
}

function normalizeDoc(doc) {
  const list = Array.isArray(doc?.entries) ? doc.entries.map(normalizeEntry).filter(Boolean) : []
  return { entries: list.slice(-MAX_ENTRIES) }
}

/** Parse a legacy memory.md: bullet lines become entries. */
function parseMd(text) {
  const entries = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.match(/^\s*[-*]\s+(.*\S)\s*$/)
    if (!match) continue
    const entry = normalizeEntry({ text: match[1], source: 'migrated' })
    if (entry) entries.push(entry)
  }
  return { entries }
}

async function readDoc(scope, project) {
  if (scope === 'project' && !project) return { entries: [] }
  try {
    const raw = await fs.readFile(fileFor(scope, project), 'utf8')
    return normalizeDoc(JSON.parse(raw))
  } catch {
    // fall back to legacy markdown
  }
  try {
    const md = await fs.readFile(mdFor(scope, project), 'utf8')
    const doc = parseMd(md)
    if (doc.entries.length > 0) {
      await writeDoc(scope, project, doc)
      return doc
    }
  } catch {
    // no memory yet
  }
  return { entries: [] }
}

async function writeDoc(scope, project, doc) {
  if (scope === 'project' && !project) return normalizeDoc(doc)
  const normalized = normalizeDoc(doc)
  const file = fileFor(scope, project)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  // human-readable mirror
  try {
    const md = `${normalized.entries.map((e) => `- ${e.text}`).join('\n')}${normalized.entries.length ? '\n' : ''}`
    await fs.writeFile(mdFor(scope, project), md, 'utf8')
  } catch {
    // mirror is optional
  }
  return normalized
}

export async function listMemory(project) {
  const global = await readDoc('global', project)
  const proj = project ? await readDoc('project', project) : { entries: [] }
  return { global: global.entries, project: proj.entries }
}

export async function addMemory(project, { scope = 'global', text, source = 'user' } = {}) {
  const value = String(text ?? '').trim()
  if (value === '') throw Object.assign(new Error('记忆内容不能为空'), { code: 'bad-request' })
  const doc = await readDoc(scope, project)
  const entry = normalizeEntry({ text: value, source })
  doc.entries.push(entry)
  await writeDoc(scope, project, doc)
  return entry
}

export async function updateMemory(project, { scope = 'global', id, text } = {}) {
  const value = String(text ?? '').trim()
  if (value === '') throw Object.assign(new Error('记忆内容不能为空'), { code: 'bad-request' })
  const doc = await readDoc(scope, project)
  const entry = doc.entries.find((e) => e.id === id)
  if (!entry) throw Object.assign(new Error(`memory entry not found: ${id}`), { code: 'not-found' })
  entry.text = value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value
  entry.updatedAt = nowIso()
  await writeDoc(scope, project, doc)
  return entry
}

export async function deleteMemory(project, { scope = 'global', id } = {}) {
  const doc = await readDoc(scope, project)
  const before = doc.entries.length
  doc.entries = doc.entries.filter((e) => e.id !== id)
  await writeDoc(scope, project, doc)
  return { deleted: doc.entries.length !== before }
}

/** Sync read for the creator notice (session start). Never throws. */
function readDocSync(file, mdFile) {
  try {
    const raw = fsSync.readFileSync(file, 'utf8')
    return normalizeDoc(JSON.parse(raw)).entries
  } catch {
    try {
      const md = fsSync.readFileSync(mdFile, 'utf8')
      return parseMd(md).entries
    } catch {
      return []
    }
  }
}

/** Text block embedded into the creator notice at session start. */
export function memoryInjectionText(project) {
  const globalEntries = readDocSync(globalMemoryFile(), globalMemoryMd())
  const projectEntries = readDocSync(projectMemoryFile(project), projectMemoryMd(project))
  const lines = []
  if (globalEntries.length > 0) {
    lines.push('### 全局记忆（跨项目，关于你怎么做事）')
    for (const e of globalEntries) lines.push(`- ${e.text}`)
  }
  if (projectEntries.length > 0) {
    lines.push('### 项目记忆（这个 skill 专属）')
    for (const e of projectEntries) lines.push(`- ${e.text}`)
  }
  if (lines.length === 0) {
    return '（记忆为空：用户说「记住……」时再写；默认写全局记忆。）'
  }
  return lines.join('\n')
}
