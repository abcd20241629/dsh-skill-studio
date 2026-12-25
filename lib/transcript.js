/**
 * Session events → one readable transcript text for the auditor.
 * Pure: works on the array returned by `session.snapshotEvents()`.
 */

const TOOL_RESULT_LIMIT = 2000
/** Injected context (instructions, skill catalog, time) is not conversation; keep only a clipped trace. */
const INJECT_LIMIT = 200
const MAX_TRANSCRIPT_CHARS = 400_000

function blockText(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const parts = []
  for (const block of list) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function clip(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…（截断，原 ${value.length} 字）`
}

function oneLine(text) {
  return String(text ?? '').replace(/\r?\n/g, ' ⏎ ').trim()
}

/**
 * @param {Array<object>} events Session events `{ type, seq, time, data }`
 * @returns {string}
 */
export function eventsToTranscript(events) {
  const list = Array.isArray(events) ? events : []
  const lines = []
  for (const event of list) {
    if (!event || typeof event !== 'object') continue
    const seq = event.seq ?? '?'
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const push = (body) => lines.push(`[${seq}] ${body}`)

    switch (event.type) {
      case 'user/message': {
        const message = data
        const source = message.source && typeof message.source === 'object' ? message.source : {}
        const text = blockText(message.content).trim()
        if (text === '') break
        if (source.kind === 'user') push(`user/message: ${text}`)
        else push(`user/message(注入/${String(source.kind ?? 'context')}，非用户输入): ${clip(text, INJECT_LIMIT)}`)
        break
      }
      case 'assistant/message': {
        const text = blockText(data.message?.content).trim()
        if (text !== '') push(`assistant/message: ${text}`)
        break
      }
      case 'tool/call': {
        const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
        push(`tool/call ${String(data.name ?? '?')}(${clip(args, 4000)})`)
        break
      }
      case 'tool/result': {
        const message = data.message && typeof data.message === 'object' ? data.message : {}
        const text = blockText(message.content)
        const failed = data.error || message.isError === true
        push(`tool/result${failed ? '（失败）' : ''}: ${clip(text, TOOL_RESULT_LIMIT)}`)
        break
      }
      case 'turn/end': {
        const reason = data.reason && typeof data.reason === 'object' ? JSON.stringify(data.reason) : String(data.reason ?? '')
        push(`turn/end: ${reason}`)
        break
      }
      case 'turn/start': {
        push(`turn/start: turn ${data.turn ?? '?'}`)
        break
      }
      default:
        break
    }
  }
  const joined = lines.join('\n')
  if (joined.length <= MAX_TRANSCRIPT_CHARS) return joined
  const head = joined.slice(0, MAX_TRANSCRIPT_CHARS / 2)
  const tail = joined.slice(-MAX_TRANSCRIPT_CHARS / 2)
  return `${head}\n…（记录过长，中间 ${joined.length - MAX_TRANSCRIPT_CHARS} 字省略）…\n${tail}`
}

/** Extract a short preview of the transcript for UI badges (first user text). */
export function firstUserText(events) {
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    const text = blockText(event.data?.content).trim()
    if (text !== '') return oneLine(text).slice(0, 120)
  }
  return ''
}

/**
 * Structured transcript for the UI: user / assistant / tool blocks.
 * Injected context (source.kind !== 'user') is hidden; tool calls and results
 * are paired by callId. Pure, same input as eventsToTranscript.
 *
 * @param {Array<object>} events Session events `{ type, seq, time, data }`
 * @returns {Array<object>} blocks `{ kind, seq, time, text?, name?, args?, result?, failed?, done? }`
 */
export function eventsToBlocks(events) {
  const list = Array.isArray(events) ? events : []
  const blocks = []
  const toolByCall = new Map()
  let lastTool = null
  for (const event of list) {
    if (!event || typeof event !== 'object') continue
    const seq = event.seq ?? null
    const time = event.time ?? null
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    switch (event.type) {
      case 'user/message': {
        const source = data.source && typeof data.source === 'object' ? data.source : {}
        if (source.kind !== 'user') break
        const text = blockText(data.content).trim()
        if (text !== '') blocks.push({ kind: 'user', seq, time, text })
        break
      }
      case 'assistant/message': {
        const text = blockText(data.message?.content).trim()
        if (text !== '') blocks.push({ kind: 'assistant', seq, time, text })
        break
      }
      case 'tool/call': {
        const rawArgs = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
        const block = {
          kind: 'tool',
          seq,
          time,
          callId: data.callId ?? null,
          name: String(data.name ?? 'tool'),
          args: clip(rawArgs, String(data.name) === 'ask_user_question' ? 20000 : 4000),
          result: '',
          failed: false,
          done: false,
        }
        blocks.push(block)
        lastTool = block
        if (data.callId) toolByCall.set(data.callId, block)
        break
      }
      case 'tool/result': {
        const message = data.message && typeof data.message === 'object' ? data.message : {}
        const callId = message.toolCallId ?? data.callId ?? null
        const block = (callId && toolByCall.get(callId)) || lastTool
        if (block) {
          block.result = clip(blockText(message.content), TOOL_RESULT_LIMIT)
          block.failed = Boolean(data.error || message.isError === true)
          block.done = true
        }
        break
      }
      default:
        break
    }
  }
  return blocks
}
