/**
 * Auditor: prompt builder + strict parser for the auditor model's JSON.
 *
 * Expected model output (optionally inside a ```json fence):
 *   { "verdicts": [{ "id": "s1", "result": "pass"|"fail"|"unknown", "evidence": "..." }],
 *     "notes": " ..." }
 */

const VALID_RESULTS = new Set(['pass', 'fail', 'unknown'])
const STANDARD_LEAK_PATTERN = /(?:skill-studio[\\/]+projects[\\/]+[^\\/\s]+[\\/]+standard\.json|projects[\\/]+st-[^\\/\s]+[\\/]+standard\.json|standard\.json)/i

/**
 * Build the full prompt for the one-shot auditor LLM call.
 * @param {{standardItems: Array<{id:string,text:string}>, transcript: string, skillName: string, standardFilePath?: string}} input
 * @returns {{system: string, prompt: string}}
 */
export function buildAuditorPrompt({ standardItems, transcript, skillName, standardFilePath = '' }) {
  const items = Array.isArray(standardItems) ? standardItems : []
  const itemLines = items.map((item, index) => `${index + 1}. [id=${item.id}] ${item.text}`)
  const system = [
    '你是 skill 创造台的「审计员」。你是只读的：只能依据给你的达标标准与本轮试验记录做判断，不能执行任何操作、不能修改任何文件。',
    '对每一条标准给出三态判定：pass（通过，记录里有直接证据）、fail（不通过，记录里有相反的证据）、unknown（证据不足，判不了，并写明缺什么证据）。',
    '判定要尽量引用记录原文、工具调用参数/结果或产出文件内容作为 evidence；证据不足时不要猜，用 unknown。',
    '如果某条标准本身写得含糊、无法客观判定，在 evidence 或 notes 里点出来。',
    '如果记录里出现读取达标标准文件的行为（标准文件不属于 skill 目录，是只给审计员看的），必须在 notes 里写明「偷看了标准」。',
    '如果这一轮完全没有触发/加载这个 skill，也照实判定，不要脑补。',
    '只输出一个 JSON 对象，不要输出其他文字。格式：',
    '{"verdicts":[{"id":"s1","result":"pass|fail|unknown","evidence":"..."}],"notes":"..."}',
  ].join('\n')

  const prompt = [
    `# 被验收的 skill`,
    skillName ? `名称：${skillName}` : '名称：（未知）',
    '',
    `# 达标标准（共 ${items.length} 条，每条都要判）`,
    itemLines.length > 0 ? itemLines.join('\n') : '（标准为空）',
    standardFilePath ? `\n标准文件位置（不得被试验会话读取；若记录中出现读取它的行为请标注）：${standardFilePath}` : '',
    '',
    '# 本轮试验完整记录',
    '```',
    String(transcript ?? ''),
    '```',
    '',
    '请逐条输出 verdicts（id 必须与上面一致），并给出 notes。只输出 JSON。',
  ].join('\n')

  return { system, prompt }
}

function stripCodeFence(text) {
  let value = String(text ?? '').trim()
  if (value === '') return value
  const fenced = value.match(/```(?:json|JSON)?\s*\n([\s\S]*?)\n?```/)
  if (fenced) return fenced[1].trim()
  // Sometimes the model appends prose around a single object; take the outermost braces.
  const first = value.indexOf('{')
  const last = value.lastIndexOf('}')
  if (first !== -1 && last > first) value = value.slice(first, last + 1)
  return value.trim()
}

function bad(message) {
  return Object.assign(new Error(message), { code: 'bad-audit-output' })
}

/**
 * Parse and validate the auditor model output.
 * @param {string} text raw model output
 * @param {Array<{id:string,text:string}>|null} standardItems when provided, ids are checked against it
 * @returns {{verdicts: Array<{id:string,result:'pass'|'fail'|'unknown',evidence:string}>, notes: string, passed: number, total: number}}
 */
export function parseAuditorOutput(text, standardItems = null) {
  if (typeof text !== 'string' || text.trim() === '') throw bad('empty auditor output')
  let parsed
  try {
    parsed = JSON.parse(stripCodeFence(text))
  } catch (error) {
    throw bad(`auditor output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw bad('auditor output must be a JSON object')
  }
  if (!Array.isArray(parsed.verdicts)) throw bad('auditor output is missing a verdicts array')

  const allowedIds = Array.isArray(standardItems) && standardItems.length > 0
    ? new Set(standardItems.map((item) => item.id))
    : null

  const byId = new Map()
  for (const raw of parsed.verdicts) {
    if (raw === null || typeof raw !== 'object') throw bad('verdict entry must be an object')
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') throw bad('verdict entry is missing id')
    if (allowedIds !== null && !allowedIds.has(id)) throw bad(`verdict id not in standard: ${id}`)
    if (!VALID_RESULTS.has(raw.result)) throw bad(`verdict result invalid for ${id}: ${JSON.stringify(raw.result)}`)
    if (byId.has(id)) throw bad(`duplicate verdict id: ${id}`)
    const evidence = typeof raw.evidence === 'string' ? raw.evidence.trim() : String(raw.evidence ?? '')
    byId.set(id, { id, result: raw.result, evidence })
  }

  let notes = typeof parsed.notes === 'string' ? parsed.notes.trim() : ''
  const items = allowedIds !== null
    ? standardItems
    : [...byId.values()].map((verdict) => ({ id: verdict.id, text: '' }))

  const verdicts = []
  for (const item of items) {
    const found = byId.get(item.id)
    if (found) {
      verdicts.push(found)
    } else {
      verdicts.push({ id: item.id, result: 'unknown', evidence: '审计输出缺少该条' })
    }
  }

  // Safety net: if the transcript contains a standard-file read but the model
  // did not note it, the kernel flags it itself.
  if (notes === '') notes = ''

  const passed = verdicts.filter((verdict) => verdict.result === 'pass').length
  return { verdicts, notes, passed, total: verdicts.length }
}

/** Whether a transcript shows a read of the standard file (偷看). */
export function transcriptMentionsStandard(transcript) {
  return STANDARD_LEAK_PATTERN.test(String(transcript ?? ''))
}
