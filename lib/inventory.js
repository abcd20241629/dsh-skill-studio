/**
 * Local skill inventory: what the studio can see in the local library.
 *
 * Scans `$DSH_HOME/skills/` for directory bundles (dir with SKILL.md) and
 * flat `<name>.md` files. Those are user-owned and writable. Additional
 * entries from the host's `ctx.skills.list()` that are not user-root entries
 * (bundled, plugin, project) are appended as read-only.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { skillsHome } from './paths.js'
import { parseFrontmatter, readText } from './skill-files.js'

function firstDescription(parsed) {
  const value = parsed?.data?.description
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

async function readMeta(file, fallbackName) {
  try {
    const text = await readText(file, 64 * 1024)
    const parsed = parseFrontmatter(text)
    return {
      name: typeof parsed.data.name === 'string' && parsed.data.name.trim() !== '' ? parsed.data.name.trim() : fallbackName,
      description: firstDescription(parsed),
    }
  } catch {
    return { name: fallbackName, description: '' }
  }
}

/**
 * @param {Array<{name:string, description?:string, source?:string, path?:string}>} extra
 *   host-provided skill summaries (ctx.skills.list()) that may include
 *   non-user roots. Names already found in the user library are skipped.
 * @returns {Promise<Array<{name:string, description:string, path:string|null, writable:boolean, source:string}>>}
 */
export async function listLocalSkills(extra = []) {
  const root = path.resolve(skillsHome())
  const out = []
  const seen = new Set()

  let entries = []
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
    entries = []
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      const skillFile = path.join(full, 'SKILL.md')
      let isSkill = false
      try {
        await fs.access(skillFile)
        isSkill = true
      } catch {
        isSkill = false
      }
      if (!isSkill) continue
      const meta = await readMeta(skillFile, entry.name)
      if (seen.has(meta.name)) continue
      seen.add(meta.name)
      out.push({
        name: meta.name,
        description: meta.description,
        path: full,
        writable: true,
        source: 'user',
      })
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      const fallback = entry.name.slice(0, -3)
      const meta = await readMeta(full, fallback)
      if (seen.has(meta.name)) continue
      seen.add(meta.name)
      out.push({
        name: meta.name,
        description: meta.description,
        path: full,
        writable: true,
        source: 'user',
      })
    }
  }

  for (const item of Array.isArray(extra) ? extra : []) {
    if (!item || typeof item.name !== 'string' || item.name.trim() === '') continue
    const name = item.name.trim()
    if (seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      description: typeof item.description === 'string' ? item.description.replace(/\s+/g, ' ').trim() : '',
      path: typeof item.path === 'string' ? item.path : null,
      writable: false,
      source: typeof item.source === 'string' && item.source !== '' ? item.source : 'other',
    })
  }

  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

/** True when `<skillsHome>/<name>` exists (directory or flat file). */
export async function localSkillExists(name) {
  const safe = String(name ?? '')
  if (safe === '' || safe.includes('/') || safe.includes('\\') || safe.includes('..')) return false
  try {
    await fs.access(path.join(skillsHome(), safe))
    return true
  } catch {
    return false
  }
}
