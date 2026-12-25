#!/usr/bin/env node
/**
 * Static checks: `node --check` every JS file in lib/ and scripts/, and
 * import every lib module to catch broken exports without a DSH host.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function collect(dir) {
  const out = []
  let entries = []
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await collect(full)))
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full)
  }
  return out
}

const files = [...(await collect(path.join(root, 'lib'))), ...(await collect(path.join(root, 'scripts')))]
let failed = 0

for (const file of files) {
  try {
    await execFileAsync(process.execPath, ['--check', file], { windowsHide: true })
    console.log(`check  ok  ${path.relative(root, file)}`)
  } catch (error) {
    failed += 1
    console.error(`check  FAIL ${path.relative(root, file)}\n${error.stderr || error.message}`)
  }
}

// lib/client.js runs in the browser (window.__ModuleLoader__), so it can only
// be syntax-checked here, never imported under Node.
const browserOnly = new Set(['client.js'])
for (const file of files.filter((f) => f.startsWith(path.join(root, 'lib')) && !browserOnly.has(path.basename(f)))) {
  try {
    await import(pathToFileURL(file).href)
    console.log(`import ok  ${path.relative(root, file)}`)
  } catch (error) {
    failed += 1
    console.error(`import FAIL ${path.relative(root, file)}\n${error.stack || error.message}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log(`\nall ${files.length} files passed`)
