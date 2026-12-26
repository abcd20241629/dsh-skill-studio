/**
 * DSH host adapter for skill 创造台.
 *
 * Maps the studio kernel's host interface onto real DSH services:
 *   createSession(cwd?)        ctx.sessionController.create({ cwd }) -> { sessionId }
 *   send(sessionId, text)      ctx.sessionController.prompt(request, signal)
 *   prompt(sessionId, text)    send + wait agent.whenIdle() + last assistant text
 *   inject(sessionId, text)    agent.inject(userMessage) without waking the driver
 *   readEvents(sessionId)      ctx.sessions.get(id).snapshotEvents(), cold fallback
 *                              ctx.sessionController.inspect(id)
 *   llmOnce({system, prompt})  ctx.llm.stream(GenerateOptions) -> accumulated text
 *   listSkills()               ctx.skills.list({}) -> readable summaries
 *
 * Nothing here depends on DSH at import time: every service is read lazily
 * from the context passed to createHost(ctx), so the module loads (and tests)
 * without a running DSH.
 */
import { randomUUID } from 'node:crypto'
import { readSettings } from './project-store.js'

const IDLE_TIMEOUT_MS = 10 * 60 * 1000
const LLM_TIMEOUT_MS = 5 * 60 * 1000
/** Output budget for the one-shot auditor: reasoning effort 'high' needs headroom for the JSON body. */
const LLM_MAX_TOKENS = 8192
const INJECT_SOURCE_KIND = 'plugin:dsh-skill-studio'

function serviceError(code, message) {
  return Object.assign(new Error(message), { code })
}

function getService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

function blocksToText(content) {
  const list = Array.isArray(content) ? content : []
  return list
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** A user-role message shaped like `createUserMessage(...)` from @deepseek-ai/dsh-llm. */
function userMessage(text, sourceKind) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: sourceKind },
  }
}

function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(serviceError('timeout', message)), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Create the host adapter over a DSH plugin context.
 * @param {object} ctx DSH Cordis context (or any object exposing `get(name)`).
 */
export function createHost(ctx) {
  // ── sessions ────────────────────────────────────────────────────────────

  async function resolveRoleSelection(role) {
    if (typeof role !== 'string' || role === '') return null
    const settings = await readSettings()
    const value = settings.roles?.[role]
    if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return null
    return {
      provider: value.provider,
      model: value.model,
      ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort !== ''
        ? { reasoningEffort: value.reasoningEffort }
        : {}),
    }
  }

  async function createSession(cwd, role) {
    const controller = getService(ctx, 'sessionController')
    if (!controller || typeof controller.create !== 'function') {
      throw serviceError('no-session-controller', 'the sessionController service is unavailable in this DSH host')
    }
    const request = typeof cwd === 'string' && cwd !== '' ? { cwd } : {}
    const created = await controller.create(request)
    const sessionId = typeof created === 'string' ? created : created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw serviceError('no-session', 'sessionController.create returned no sessionId')
    }
    const selection = await resolveRoleSelection(role)
    if (selection) {
      if (typeof controller.selectModel !== 'function') {
        throw serviceError('no-select-model', 'the sessionController service cannot select a model in this DSH host')
      }
      await controller.selectModel({ sessionId, ...selection })
    }
    return sessionId
  }

  /** Admit one prompt through the stock controller path. */
  async function admitPrompt(sessionId, text) {
    const controller = getService(ctx, 'sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      throw serviceError('no-session-controller', 'the sessionController service is unavailable in this DSH host')
    }
    const signal = AbortSignal.timeout(IDLE_TIMEOUT_MS)
    await controller.prompt(
      {
        requestId: `studio-${randomUUID()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: String(text ?? '') }],
      },
      signal,
    )
  }

  /** Interject into a running turn (same as typing mid-turn in a DSH session). */
  async function steer(sessionId, text) {
    const controller = getService(ctx, 'sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      throw serviceError('no-session-controller', 'the sessionController service is unavailable in this DSH host')
    }
    await controller.prompt(
      {
        requestId: `studio-${randomUUID()}`,
        sessionId,
        mode: 'steer',
        content: [{ type: 'text', text: String(text ?? '') }],
      },
      AbortSignal.timeout(60 * 1000),
    )
    return { accepted: true }
  }

  /** Cancel the active turn of a session (the "stop" button). */
  async function cancel(sessionId) {
    const controller = getService(ctx, 'sessionController')
    if (!controller || typeof controller.cancel !== 'function') {
      throw serviceError('no-session-controller', 'the sessionController service cannot cancel a turn in this DSH host')
    }
    const result = await controller.cancel({ sessionId })
    return result && typeof result === 'object' ? result : { accepted: true }
  }

  /**
   * Answer an `ask_user_question` tool call (the same path the DSH question
   * card uses: ctx.userQuestions.answer(agent, callId, answer)).
   */
  async function answerQuestion(sessionId, callId, answers) {
    const questions = getService(ctx, 'userQuestions')
    const agents = getService(ctx, 'agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (!questions || typeof questions.answer !== 'function') {
      throw serviceError('no-user-questions', 'the userQuestions service is unavailable in this DSH host')
    }
    if (!agent) throw serviceError('no-session', `agent is not live: ${sessionId}`)
    const accepted = questions.answer(agent, callId, { answers })
    return { accepted: accepted !== false }
  }

  async function readEvents(sessionId) {
    const store = getService(ctx, 'sessions')
    const live = typeof store?.get === 'function' ? store.get(sessionId) : undefined
    if (live && typeof live.snapshotEvents === 'function') {
      return [...live.snapshotEvents()]
    }
    const controller = getService(ctx, 'sessionController')
    if (controller && typeof controller.inspect === 'function') {
      const inspected = await controller.inspect(sessionId)
      if (inspected && Array.isArray(inspected.events)) return [...inspected.events]
    }
    throw serviceError('session-cold', `session is not live and could not be inspected: ${sessionId}`)
  }

  function lastAssistantText(events) {
    const list = Array.isArray(events) ? events : []
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const event = list[index]
      if (event?.type !== 'assistant/message') continue
      const text = blocksToText(event.data?.message?.content)
      if (text.trim() !== '') return text
    }
    return ''
  }

  async function waitForIdle(sessionId, timeoutMs = IDLE_TIMEOUT_MS) {
    const agents = getService(ctx, 'agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (!agent || typeof agent.whenIdle !== 'function') return
    await withTimeout(
      Promise.resolve(agent.whenIdle()),
      timeoutMs,
      `agent did not become idle within ${Math.round(timeoutMs / 1000)}s: ${sessionId}`,
    )
  }

  /** Public: wait for a session to become idle (0 = agent not live → returns at once). */
  async function waitIdle(sessionId, timeoutMs = IDLE_TIMEOUT_MS) {
    await waitForIdle(sessionId, timeoutMs)
    return { idle: true }
  }

  /** Public: whether the session's agent is currently running a turn. */
  function agentRunning(sessionId) {
    const agents = getService(ctx, 'agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    return Boolean(agent && agent.status === 'running')
  }

  /** Fire-and-forget user prompt to a session (returns once admitted). */
  async function send(sessionId, text) {
    await admitPrompt(sessionId, text)
    return { accepted: true }
  }

  /** Send a prompt, wait until the agent is idle, return THIS turn's reply text. */
  async function prompt(sessionId, text) {
    // Only look at events after this prompt was admitted. Otherwise a turn
    // that ends with no text (e.g. max-tokens spent on reasoning) would return
    // the previous turn's assistant text — looking like a reply that never came.
    let beforeSeq = -1
    try {
      const before = await readEvents(sessionId)
      for (const event of Array.isArray(before) ? before : []) {
        const seq = Number(event?.seq)
        if (Number.isFinite(seq) && seq > beforeSeq) beforeSeq = seq
      }
    } catch {
      beforeSeq = -1
    }
    await admitPrompt(sessionId, text)
    await waitForIdle(sessionId)
    const events = await readEvents(sessionId)
    const fresh = (Array.isArray(events) ? events : []).filter((event) => {
      const seq = Number(event?.seq)
      return Number.isFinite(seq) && seq > beforeSeq
    })
    return lastAssistantText(fresh)
  }

  /**
   * Queue model-facing context without waking the driver. Returns false when
   * the agent is not live or injection is unavailable, so the caller can fall
   * back to prefixing the first prompt. A thrown error is a real failure.
   */
  async function inject(sessionId, text) {
    const agents = getService(ctx, 'agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (!agent || typeof agent.inject !== 'function') return false
    agent.inject(userMessage(text, INJECT_SOURCE_KIND))
    return true
  }

  // ── one-shot LLM ────────────────────────────────────────────────────────

  async function resolveModel() {
    const settings = await readSettings()
    const role = settings.roles?.auditor
    if (role && typeof role.provider === 'string' && typeof role.model === 'string') {
      return {
        provider: role.provider,
        model: role.model,
        ...(typeof role.reasoningEffort === 'string' && role.reasoningEffort !== ''
          ? { reasoningEffort: role.reasoningEffort }
          : {}),
      }
    }
    const defaults = getService(ctx, 'agentDefaultModel')
    const selection = typeof defaults?.currentSelection === 'function' ? defaults.currentSelection() : null
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
      throw serviceError('no-model', 'no auditor model configured and agentDefaultModel has no current selection')
    }
    return {
      provider: selection.provider,
      model: selection.model,
      ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
        ? { reasoningEffort: selection.reasoningEffort }
        : {}),
    }
  }

  /**
   * One streaming pass. Returns diagnostics as well as text: a reasoning model
   * can burn the whole output budget on reasoning-delta and finish with no
   * visible text at all (that is what made round/accept answer 422).
   */
  async function streamOnce(llm, route, system, userPrompt, maxTokens) {
    const signal = AbortSignal.timeout(LLM_TIMEOUT_MS)
    let text = ''
    let reasoningChars = 0
    let finishKind = 'none'
    let usage = null
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      system: String(system ?? ''),
      messages: [{ role: 'user', content: [{ type: 'text', text: String(userPrompt ?? '') }] }],
      maxTokens,
      signal,
    })) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta') {
        text += String(chunk.text ?? '')
      } else if (chunk.type === 'reasoning-delta') {
        reasoningChars += String(chunk.text ?? '').length
      } else if (chunk.type === 'usage') {
        usage = chunk.usage ?? usage
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason
        finishKind = reason?.kind ?? 'none'
        if (reason && (reason.kind === 'error' || reason.kind === 'aborted')) {
          const detail = reason.failure?.message || reason.failure?.code || reason.kind
          throw serviceError('llm-failed', `auditor model call ${reason.kind}: ${detail}`)
        }
      }
    }
    return { text, finishKind, reasoningChars, usage }
  }

  async function llmOnce({ system, prompt: userPrompt } = {}) {
    const llm = getService(ctx, 'llm')
    if (!llm || typeof llm.stream !== 'function') {
      throw serviceError('no-llm', 'the llm service is unavailable in this DSH host')
    }
    const route = await resolveModel()
    const attempts = []
    // First pass: the configured route with a budget that leaves room for reasoning.
    attempts.push(await streamOnce(llm, route, system, userPrompt, LLM_MAX_TOKENS))
    if (attempts[0].text.trim() === '' && route.reasoningEffort) {
      // The chat-tuned effort can eat the whole budget. Retry on the same
      // model at the provider default effort so the answer has room to land.
      attempts.push(await streamOnce(llm, { provider: route.provider, model: route.model }, system, userPrompt, LLM_MAX_TOKENS))
    }
    const best = attempts.find((attempt) => attempt.text.trim() !== '') ?? attempts[attempts.length - 1]
    if (best.text.trim() === '') {
      const detail = attempts
        .map((attempt) => `${attempt.finishKind}/推理${attempt.reasoningChars}字/输出${attempt.usage?.outputTokens ?? '?'}tokens`)
        .join('；')
      throw serviceError('llm-failed', `审计模型没有返回正文（${detail}）`)
    }
    return best.text
  }

  // ── skills ──────────────────────────────────────────────────────────────

  async function listSkills() {
    const skills = getService(ctx, 'skills')
    if (!skills || typeof skills.list !== 'function') return []
    try {
      const list = await skills.list({})
      return (Array.isArray(list) ? list : []).map((item) => ({
        name: item?.name,
        description: item?.description,
        source: item?.source,
        path: item?.path,
      }))
    } catch {
      return []
    }
  }

  /** Load one skill definition (used to copy a read-only built-in into a draft). */
  async function readSkill(name) {
    const skills = getService(ctx, 'skills')
    if (!skills || typeof skills.get !== 'function') return null
    try {
      const definition = await skills.get(String(name), {})
      if (!definition) return null
      return {
        name: definition.name,
        description: typeof definition.description === 'string' ? definition.description : '',
        content: typeof definition.content === 'string' ? definition.content : '',
      }
    } catch {
      return null
    }
  }

  /** Provider routes currently registered with the host LLM service. */
  async function listProviders() {
    const llm = getService(ctx, 'llm')
    if (!llm || typeof llm.listProviders !== 'function') return []
    try {
      return (llm.listProviders() || []).map((item) => ({
        id: String(item?.id ?? ''),
        name: String(item?.name ?? item?.id ?? ''),
      })).filter((item) => item.id !== '')
    } catch {
      return []
    }
  }

  /** Models a provider advertises (the same catalog the DSH model picker uses). */
  async function listModels(provider) {
    const llm = getService(ctx, 'llm')
    if (!llm || typeof llm.listModels !== 'function') return []
    try {
      return (await llm.listModels(String(provider ?? '')) || []).map((item) => ({
        id: String(item?.id ?? ''),
        name: String(item?.name ?? item?.id ?? ''),
        provider: String(item?.provider ?? provider ?? ''),
        description: typeof item?.description === 'string' ? item.description : '',
      })).filter((item) => item.id !== '')
    } catch {
      return []
    }
  }

  /** Current global default model selection (used by the UI settings sheet). */
  function defaultModel() {
    const defaults = getService(ctx, 'agentDefaultModel')
    const selection = typeof defaults?.currentSelection === 'function' ? defaults.currentSelection() : null
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null
    return {
      provider: selection.provider,
      model: selection.model,
      ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
        ? { reasoningEffort: selection.reasoningEffort }
        : {}),
    }
  }

  return {
    createSession,
    send,
    prompt,
    inject,
    steer,
    cancel,
    answerQuestion,
    readEvents,
    waitIdle,
    agentRunning,
    llmOnce,
    listSkills,
    readSkill,
    listProviders,
    listModels,
    defaultModel,
  }
}

