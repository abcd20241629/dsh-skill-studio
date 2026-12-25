/**
 * The per-skill acceptance standard.
 *
 * The creator writes `<projectDir>/standard.json` (`{ "items": [{ "id", "text" }] }`).
 * The kernel keeps `history` in `studio.json` (`project.standard`) and bumps the
 * revision only when the normalized items actually change.
 */
import path from 'node:path'
import { projectDir } from './paths.js'
import { readJsonFile, saveProject, writeJsonFile } from './project-store.js'

function nowIso() {
  return new Date().toISOString()
}

export function standardFile(project) {
  return path.join(projectDir(project.id), 'standard.json')
}

function normalizeKind(raw) {
  return raw && typeof raw === 'object' && raw.kind === 'human' ? 'human' : 'agent'
}

function normalizeItems(rawItems) {
  const list = Array.isArray(rawItems) ? rawItems : []
  const used = new Set()
  const out = []
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index]
    const text = typeof raw === 'string' ? raw.trim() : String(raw?.text ?? '').trim()
    if (text === '') continue
    let id = typeof raw === 'object' && raw !== null && typeof raw.id === 'string' ? raw.id.trim() : ''
    // No explicit id: h-prefixed ids read as a human checkpoint, others as agent.
    if (id === '' || used.has(id)) id = `${normalizeKind(raw) === 'human' ? 'h' : 's'}${index + 1}`
    let suffix = 2
    const base = id
    while (used.has(id)) {
      id = `${base}-${suffix}`
      suffix += 1
    }
    used.add(id)
    const kind = normalizeKind(raw)
    out.push(kind === 'human' ? { id, text, kind: 'human' } : { id, text })
  }
  return out
}

function sameItems(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id || a[i]?.text !== b[i]?.text) return false
    if (normalizeKind(a[i]) !== normalizeKind(b[i])) return false
  }
  return true
}

function standardOf(project) {
  const standard = project?.standard ?? {}
  return {
    revision: Number.isFinite(standard.revision) ? standard.revision : 0,
    items: Array.isArray(standard.items)
      ? standard.items.map((item) => ({ id: item.id, text: item.text, ...(normalizeKind(item) === 'human' ? { kind: 'human' } : {}) }))
      : [],
    updatedAt: standard.updatedAt ?? null,
    history: Array.isArray(standard.history) ? standard.history : [],
  }
}

/** Agent-judged checkpoints (default when `kind` is absent). */
export function agentItems(items) {
  return (Array.isArray(items) ? items : []).filter((item) => normalizeKind(item) !== 'human')
}

/** Human-judged checkpoints. */
export function humanItems(items) {
  return (Array.isArray(items) ? items : []).filter((item) => normalizeKind(item) === 'human')
}

/** Read the kernel-side standard (revision, items, history). */
export function readStandard(project) {
  return standardOf(project)
}

async function applyItems(project, items) {
  const current = standardOf(project)
  const next = normalizeItems(items)
  if (sameItems(current.items, next)) {
    return { standard: current, changed: false }
  }
  const revision = current.revision + 1
  const at = nowIso()
  const standard = {
    revision,
    items: next,
    updatedAt: at,
    history: [...current.history, { revision, items: next, at }],
  }
  project.standard = standard
  return { standard, changed: true }
}

/**
 * Kernel-authoritative write: replace the standard items, bump the revision,
 * persist both standard.json (creator-facing) and studio.json (kernel record).
 */
export async function writeStandardFromItems(project, items) {
  const { standard, changed } = await applyItems(project, items)
  if (changed) {
    await writeJsonFile(standardFile(project), { items: standard.items })
    const saved = await saveProject(project)
    Object.assign(project, saved)
  }
  return { standard, changed, revision: standard.revision }
}

/**
 * Pull the creator-written standard.json into the project. Only a real content
 * change bumps the revision; a missing file or unchanged content is a no-op.
 * @returns {{changed:boolean, revision:number}}
 */
export async function syncStandardFile(project) {
  const doc = await readJsonFile(standardFile(project))
  if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.items)) {
    return { changed: false, revision: standardOf(project).revision }
  }
  const { standard, changed } = await applyItems(project, doc.items)
  if (changed) {
    // Normalize the file on disk too, so the creator sees canonical ids.
    await writeJsonFile(standardFile(project), { items: standard.items })
    const saved = await saveProject(project)
    Object.assign(project, saved)
  }
  return { changed, revision: standard.revision }
}

/** Serialize the items the creator-facing standard.json should hold. */
export async function writeStandardFile(project, items) {
  const normalized = normalizeItems(items)
  await writeJsonFile(standardFile(project), { items: normalized })
  return normalized
}
