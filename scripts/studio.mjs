#!/usr/bin/env node
/**
 * CLI for skill 创造台: POST one JSON body to
 * `${STUDIO_BASE || http://127.0.0.1:3080}/api/skill-studio/<method>`.
 *
 * Usage:
 *   node scripts/studio.mjs <method> [jsonBody | -]
 *   node scripts/studio.mjs state
 *   node scripts/studio.mjs project/get '{"id":"st-xxxx"}'
 *   echo '{"id":"st-xxxx"}' | node scripts/studio.mjs round/accept -
 */
const base = (process.env.STUDIO_BASE || 'http://127.0.0.1:3080').replace(/\/+$/, '')
const [, , method, bodyArg] = process.argv

if (!method) {
  console.error('usage: node scripts/studio.mjs <method> [jsonBody | -]')
  process.exit(2)
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

let body = {}
if (bodyArg === '-') {
  const raw = (await readStdin()).trim()
  body = raw === '' ? {} : JSON.parse(raw)
} else if (typeof bodyArg === 'string' && bodyArg.trim() !== '') {
  body = JSON.parse(bodyArg)
}

const url = `${base}/api/skill-studio/${method.replace(/^\/+/, '')}`
try {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = { ok: false, code: 'non-json', message: text }
  }
  console.log(JSON.stringify(parsed, null, 2))
  process.exitCode = res.ok && parsed.ok ? 0 : 1
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: 'network', message: error instanceof Error ? error.message : String(error) }, null, 2))
  process.exitCode = 1
}
