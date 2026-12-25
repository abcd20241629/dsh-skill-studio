/**
 * Skill directory primitives: tree walk, text read/write, copy/snapshot,
 * hashing, diff stats, safe relative paths, and SKILL.md frontmatter helpers.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { skillsHome } from './paths.js'

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SKIP_NAMES = new Set(['.git', 'node_modules'])
const MAX_HASH_BYTES = 256 * 1024 * 1024

/** Validate a kebab-case skill directory name; throws code 'bad-skill-name'. */
export function validateSkillName(name) {
  const value = String(name ?? '')
  if (!SKILL_NAME_RE.test(value)) {
    throw Object.assign(new Error(`invalid skill name: ${JSON.stringify(value)}`), { code: 'bad-skill-name' })
  }
  return value
}

/** Create (if needed) `<skillsHome>/<skillName>` and return its absolute path. */
export async function ensureSkillDir(skillName) {
  const name = validateSkillName(skillName)
  const dir = path.join(skillsHome(), name)
  await fs.mkdir(dir, { recursive: true })
  return dir
}

/**
 * Recursively list files under `dir` as posix-relative paths with sizes,
 * sorted by path. Skips `.git` and `node_modules`. Returns [] when missing.
 */
export async function readTree(dir) {
  const root = path.resolve(String(dir))
  const out = []
  async function walk(current) {
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return
      throw error
    }
    for (const entry of entries) {
      if (SKIP_NAMES.has(entry.name)) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        let size = 0
        try {
          size = (await fs.stat(full)).size
        } catch {
          // A dangling link still lists with size 0.
        }
        out.push({ path: path.relative(root, full).split(path.sep).join('/'), size })
      }
    }
  }
  await walk(root)
  // Code-unit order (not localeCompare) so the listing is stable across machines.
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return out
}

/** Read a UTF-8 text file, truncated to `maxBytes` bytes when larger. */
export async function readText(file, maxBytes = 512 * 1024) {
  const buffer = await fs.readFile(file)
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : buffer.length
  return buffer.subarray(0, limit).toString('utf8')
}

/** Write UTF-8 text atomically (temp file + rename), creating parents. */
export async function writeText(file, text) {
  const target = path.resolve(String(file))
  await fs.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`
  await fs.writeFile(tmp, String(text ?? ''), 'utf8')
  await fs.rename(tmp, target)
  return target
}

/** Remove one file; missing files are a no-op. */
export async function removeFile(file) {
  try {
    await fs.unlink(file)
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

/** Copy a directory tree into `dst` (dst may exist; files are overwritten). */
export async function copyDir(src, dst) {
  const from = path.resolve(String(src))
  const to = path.resolve(String(dst))
  await fs.rm(to, { recursive: true, force: true })
  await fs.mkdir(to, { recursive: true })
  let stat = null
  try {
    stat = await fs.stat(from)
  } catch {
    stat = null
  }
  if (stat === null || !stat.isDirectory()) return to
  await fs.cp(from, to, {
    recursive: true,
    force: true,
    filter: (source) => !SKIP_NAMES.has(path.basename(source)),
  })
  return to
}

/** Replace `dst` with an exact copy of `src` (always leaves `dst` existing). */
export async function snapshotDir(src, dst) {
  return copyDir(src, dst)
}

/**
 * Deterministic sha256 over the tree: sorted relative paths and file bytes.
 * A missing directory hashes like an empty directory.
 */
export async function hashDir(dir) {
  const root = path.resolve(String(dir))
  const tree = await readTree(root)
  const hash = createHash('sha256')
  let consumed = 0
  for (const entry of tree) {
    if (consumed > MAX_HASH_BYTES) {
      throw Object.assign(new Error('directory too large to hash'), { code: 'too-large' })
    }
    hash.update('F\0')
    hash.update(entry.path, 'utf8')
    hash.update('\0')
    let bytes
    try {
      bytes = await fs.readFile(path.join(root, entry.path))
    } catch (error) {
      if (error && error.code === 'ENOENT') continue
      throw error
    }
    consumed += bytes.length
    hash.update(String(bytes.length))
    hash.update('\0')
    hash.update(bytes)
    hash.update('\0')
  }
  return hash.digest('hex')
}

async function mapTreeHashes(dir) {
  const root = path.resolve(String(dir))
  const tree = await readTree(root)
  const map = new Map()
  for (const entry of tree) {
    const bytes = await fs.readFile(path.join(root, entry.path))
    map.set(entry.path, createHash('sha256').update(bytes).digest('hex'))
  }
  return map
}

/**
 * Compare two directories by relative path and file content.
 * @returns {{added:number, removed:number, changed:number, addedFiles:string[], removedFiles:string[], changedFiles:string[]}}
 */
export async function diffStat(oldDir, newDir) {
  const before = await mapTreeHashes(oldDir)
  const after = await mapTreeHashes(newDir)
  const addedFiles = []
  const removedFiles = []
  const changedFiles = []
  for (const [file, digest] of after) {
    if (!before.has(file)) addedFiles.push(file)
    else if (before.get(file) !== digest) changedFiles.push(file)
  }
  for (const file of before.keys()) {
    if (!after.has(file)) removedFiles.push(file)
  }
  addedFiles.sort()
  removedFiles.sort()
  changedFiles.sort()
  return {
    added: addedFiles.length,
    removed: removedFiles.length,
    changed: changedFiles.length,
    addedFiles,
    removedFiles,
    changedFiles,
  }
}

/**
 * Normalize a caller-supplied relative path inside a skill directory.
 * Rejects absolute paths and `..` escapes with code 'bad-path'.
 * @returns {string} forward-slash relative path (no leading slash)
 */
export function safeRelPath(rel) {
  const raw = String(rel ?? '').trim()
  if (raw === '') {
    throw Object.assign(new Error('empty path'), { code: 'bad-path' })
  }
  const slashed = raw.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed) || slashed.startsWith('~')) {
    throw Object.assign(new Error(`absolute path not allowed: ${raw}`), { code: 'bad-path' })
  }
  const parts = slashed.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '..')) {
    throw Object.assign(new Error(`path escapes the skill directory: ${raw}`), { code: 'bad-path' })
  }
  return parts.join('/')
}

/** Resolve a safe relative path against a base directory. */
export function resolveInside(baseDir, rel) {
  const safe = safeRelPath(rel)
  return path.join(path.resolve(String(baseDir)), ...safe.split('/'))
}

// ── SKILL.md frontmatter ─────────────────────────────────────────────────

function parseScalar(value) {
  let text = String(value ?? '').trim()
  if (text === '') return ''
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text)
    } catch {
      return text.replace(/^"|"$/g, '')
    }
  }
  if (text.startsWith("'")) {
    return text.replace(/^'|'$/g, '').replace(/''/g, "'")
  }
  return text
}

/**
 * Parse the YAML frontmatter of a markdown document (only the flat subset
 * used by SKILL.md: string scalars, quoted strings, and `>`/`|` blocks).
 * @returns {{hasFrontmatter:boolean, data:Record<string,string>, body:string, frontmatterRaw:string}}
 */
export function parseFrontmatter(text) {
  const source = String(text ?? '')
  const match = source.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { hasFrontmatter: false, data: {}, body: source, frontmatterRaw: '' }
  const raw = match[1]
  const body = source.slice(match[0].length)
  const data = {}
  const lines = raw.split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const pair = line.match(/^([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$/)
    if (!pair) {
      index += 1
      continue
    }
    const key = pair[1]
    const rest = (pair[2] ?? '').trim()
    if (rest === '>' || rest === '|' || rest === '>-' || rest === '|-' || rest === '>+' || rest === '|+') {
      const block = []
      index += 1
      while (index < lines.length && (/^\s+/.test(lines[index]) || lines[index].trim() === '')) {
        block.push(lines[index].replace(/^\s{2}|\t/, ''))
        index += 1
      }
      while (block.length > 0 && block[block.length - 1].trim() === '') block.pop()
      if (rest.startsWith('|')) {
        data[key] = block.join('\n')
      } else {
        // Folded block: single newlines become spaces; blank lines keep a newline.
        data[key] = block
          .reduce((acc, item) => {
            if (item.trim() === '') return `${acc}\n`
            if (acc === '' || acc.endsWith('\n')) return `${acc}${item}`
            return `${acc} ${item}`
          }, '')
          .trim()
      }
      continue
    }
    data[key] = parseScalar(rest)
    index += 1
  }
  return { hasFrontmatter: true, data, body, frontmatterRaw: raw }
}

function yamlQuote(value) {
  const text = String(value ?? '')
  if (/^[A-Za-z0-9 _.,:;/()（）\u4e00-\u9fff\-]+$/.test(text) && !/[:#]/.test(text) && !text.startsWith(' ') && !text.endsWith(' ')) {
    return text
  }
  return JSON.stringify(text)
}

/**
 * Rewrite the `description` (and optionally `name`) keys of a SKILL.md text,
 * preserving other frontmatter lines and the body. Creates frontmatter when absent.
 */
export function setFrontmatterField(text, updates) {
  const source = String(text ?? '')
  const { hasFrontmatter, frontmatterRaw, body } = parseFrontmatter(source)
  const lines = hasFrontmatter && frontmatterRaw !== '' ? frontmatterRaw.split(/\r?\n/) : []
  const remaining = new Set(Object.keys(updates))
  const out = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const pair = line.match(/^([A-Za-z0-9_-]+):/)
    const key = pair ? pair[1] : null
    if (key !== null && remaining.has(key)) {
      out.push(`${key}: ${yamlQuote(updates[key])}`)
      remaining.delete(key)
      // Drop continuation lines belonging to the replaced key.
      while (index + 1 < lines.length && (/^\s+/.test(lines[index + 1]) || lines[index + 1].trim() === '')) {
        const next = lines[index + 1]
        if (next.trim() === '') break
        index += 1
      }
      continue
    }
    out.push(line)
  }
  for (const key of remaining) {
    out.push(`${key}: ${yamlQuote(updates[key])}`)
  }
  const fm = out.join('\n')
  const head = `---\n${fm}${fm.endsWith('\n') ? '' : '\n'}---\n`
  return `${head}${hasFrontmatter ? body : source}`
}

/** Read the SKILL.md frontmatter of a skill directory; missing file → null. */
export async function readSkillMeta(skillDir) {
  try {
    const text = await readText(path.join(skillDir, 'SKILL.md'), 128 * 1024)
    const parsed = parseFrontmatter(text)
    return {
      name: parsed.data.name ?? '',
      description: parsed.data.description ?? '',
      hasFrontmatter: parsed.hasFrontmatter,
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}
