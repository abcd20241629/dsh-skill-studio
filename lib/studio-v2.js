/**
 * skill 创造台 v2 — creator-driven testing.
 *
 * Adds: trials (实验田), per-case scoring (交卷), human checkpoints with reasons,
 * creator tools (studio_* registered through ctx.tools), loop state, memory CRUD,
 * and the host watchdog that nudges an idle creator while the loop is running.
 *
 * Does not import anything from the HTTP route table except the shared session
 * helpers exported by http.js (no cycle: http.js never imports this module).
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectDir } from './paths.js'
import { migrateDrafts } from './isolation.js'
import { listProjects, loadProject, saveProject } from './project-store.js'
import { latestVersion, restoreVersionAsNew, versionLabels, versionSkillDir } from './versions.js'
import { readStandard, standardFile, agentItems, humanItems } from './standard.js'
import { buildAuditorPrompt, parseAuditorOutput, transcriptMentionsStandard } from './audit.js'
import { eventsToBlocks, eventsToTranscript } from './transcript.js'
import { readText } from './skill-files.js'
import {
  closeTrial,
  createTrial,
  currentOpenTrial,
  findCase,
  latestTrial,
  listTrials,
  loadTrial,
  saveTrial,
  startCaseAttempt,
  upsertCase,
} from './trials.js'
import {
  listScores,
  loadScore,
  saveScore,
  scoreAligned,
  scoreAllPass,
  scoresDir,
  scoresOfTrial,
} from './scores.js'
import {
  isV2Project,
  readContract,
  readLoop,
  readTestplan,
  saveContract,
  saveLoop,
  saveTestplan,
} from './studio-files.js'
import { addMemory, deleteMemory, listMemory, updateMemory } from './memory.js'
import {
  ensureCreatorSession,
  ensureTesterNotice,
  promptCreator,
  syncProject,
  testerNotice,
} from './http.js'

const STATUS_BY_CODE = {
  'bad-request': 400,
  'bad-id': 400,
  'no-version': 400,
  'no-standard': 400,
  'not-found': 404,
  'no-trial': 409,
  'no-session': 409,
  'no-case': 404,
  'forbidden': 403,
  'bad-score': 400,
  'human-pending': 409,
  'internal': 500,
}

function bad(message, code = 'bad-request') {
  return Object.assign(new Error(message), { code })
}

function nowIso() {
  return new Date().toISOString()
}

function maxSeq(events) {
  let max = 0
  for (const event of Array.isArray(events) ? events : []) {
    const seq = Number(event?.seq)
    if (Number.isFinite(seq) && seq > max) max = seq
  }
  return max
}

function lastAssistantText(blocks) {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i]
    if (b && b.kind === 'assistant' && typeof b.text === 'string' && b.text.trim() !== '') return b.text
  }
  return ''
}

async function safeEvents(host, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return []
  try {
    const events = await host.readEvents(sessionId)
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

/**
 * @param {object} host DSH host adapter (lib/host.js)
 */
export function createStudioV2(host) {
  if (!host || typeof host !== 'object') throw new Error('createStudioV2(host) requires a host adapter')

  const routes = []
  const route = (name, handler) => {
    routes.push({
      kind: 'exact',
      path: `/api/skill-studio/${name}`,
      handler: async (req, res) => {
        const sendJson = (status, payload) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(payload))
        }
        try {
          if (req.method !== 'POST') return sendJson(405, { ok: false, code: 'bad-method', message: `method not allowed: ${req.method}` })
          const chunks = []
          let size = 0
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            size += buf.length
            if (size > 16 * 1024 * 1024) throw bad('body too large', 'bad-request')
            chunks.push(buf)
          }
          let body = {}
          if (chunks.length > 0) {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
            } catch {
              throw bad('malformed JSON body', 'bad-request')
            }
          }
          const value = await handler(body)
          sendJson(200, { ok: true, value })
        } catch (error) {
          const code = (error && error.code) || 'internal'
          sendJson(STATUS_BY_CODE[code] ?? 500, {
            ok: false,
            code: String(code),
            message: error instanceof Error ? error.message : String(error),
          })
        }
      },
    })
  }

  async function loadOrThrow(id) {
    await migrateDrafts()
    const projectId = String(id ?? '').trim()
    if (projectId === '') throw bad('id is required', 'bad-id')
    const project = await loadProject(projectId)
    if (project === null) throw bad(`project not found: ${projectId}`, 'not-found')
    return project
  }

  // ── state / overview ──────────────────────────────────────────────────────

  function compactTrial(trial) {
    if (!trial) return null
    return {
      n: trial.n,
      version: trial.version,
      status: trial.status,
      sessionId: trial.sessionId,
      openedAt: trial.openedAt,
      closedAt: trial.closedAt,
      cases: trial.cases,
    }
  }

  /**
   * Scores written before anchors existed fall back to their trial's case
   * record: the run's `lastSeq` still points past the assistant output it
   * judged (the UI resolves the last block with seq <= anchor).
   */
  async function attachScoreAnchors(project, scores) {
    const list = Array.isArray(scores) ? scores : []
    if (list.length === 0) return []
    const trialCache = new Map()
    const out = []
    for (const s of list) {
      let trial = trialCache.get(s.trial)
      if (trial === undefined) {
        trial = await loadTrial(project, s.trial)
        trialCache.set(s.trial, trial)
      }
      const run = (trial?.cases ?? []).find((c) => c.scoreId === s.id) ?? null
      const anchorSeq = Number.isFinite(s.anchorSeq)
        ? s.anchorSeq
        : (Number.isFinite(run?.anchorSeq)
            ? run.anchorSeq
            : (Number.isFinite(run?.lastSeq) ? run.lastSeq : null))
      const toSeq = Number.isFinite(s.toSeq) ? s.toSeq : (Number.isFinite(run?.lastSeq) ? run.lastSeq : anchorSeq)
      const attempt = Number.isFinite(s.attempt) ? s.attempt : (run?.attempt ?? null)
      out.push({ ...s, anchorSeq, toSeq, attempt })
    }
    return out
  }

  async function overview(project) {
    const labels = versionLabels(project)
    const trial = await latestTrial(project)
    const loop = await readLoop(project)
    const contract = await readContract(project)
    const plan = await readTestplan(project)
    const scores = trial ? await attachScoreAnchors(project, await scoresOfTrial(project, trial.n)) : []
    const latestMap = new Map()
    for (const s of scores) latestMap.set(s.caseId, s)
    const latestByCase = [...latestMap.values()]
    const items = Array.isArray(project.standard?.items) ? project.standard.items : []

    // 顶栏数字沿用 v1 语义：最近一次「对得上当前版本 + 标准」的交卷。
    const aligned = scores.filter((s) => scoreAligned(project, s)).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0] ?? null
    let view = null
    if (aligned) {
      const verdicts = {}
      for (const item of items) verdicts[item.id] = null
      for (const v of aligned.agentVerdicts) {
        if (Object.prototype.hasOwnProperty.call(verdicts, v.id)) verdicts[v.id] = v.result
      }
      for (const v of aligned.humanVerdicts) {
        if (Object.prototype.hasOwnProperty.call(verdicts, v.id)) verdicts[v.id] = v.result
      }
      const passed = items.filter((it) => verdicts[it.id] === 'pass').length
      view = { scoreId: aligned.id, passed, total: items.length, verdicts, pendingHuman: aligned.pendingHuman }
    }

    return {
      labels,
      loop,
      contract,
      testplan: plan ? { cases: plan.cases } : null,
      trial: compactTrial(trial),
      trials: (await listTrials(project)).map((t) => ({ n: t.n, version: t.version, status: t.status, openedAt: t.openedAt, closedAt: t.closedAt, caseCount: new Set(t.cases.map((c) => c.caseId)).size })),
      scores,
      latestByCase,
      view,
      standardItems: items.map((it) => ({ id: it.id, text: it.text, kind: it.kind === 'human' ? 'human' : 'agent' })),
      currentVersion: project.currentVersion,
      currentLabel: labels[project.currentVersion] || null,
    }
  }

  /** Compact state for the creator tool. */
  async function stateSummary(project) {
    const ov = await overview(project)
    return {
      project: {
        id: project.id,
        skillName: project.skillName,
        displayName: project.displayName,
        currentVersion: project.currentVersion,
        currentLabel: ov.currentLabel,
        standardRevision: project.standard?.revision ?? 0,
      },
      loop: ov.loop,
      trial: ov.trial
        ? {
            n: ov.trial.n,
            status: ov.trial.status,
            version: ov.trial.version,
            versionLabel: ov.labels[ov.trial.version] || `v${ov.trial.version}`,
          }
        : null,
      trials: ov.trials,
      cases: ov.trial?.cases ?? [],
      latestScores: ov.latestByCase.map((s) => ({
        scoreId: s.id,
        caseId: s.caseId,
        attempt: s.attempt,
        passed: s.passed,
        total: s.total,
        pendingHuman: s.pendingHuman,
        humanVerdicts: s.humanVerdicts,
        allPass: scoreAllPass(s),
        createdAt: s.createdAt,
      })),
      view: ov.view,
      contract: ov.contract ? { purpose: ov.contract.purpose, autonomy: ov.contract.autonomy ?? null, confirmedAt: ov.contract.confirmedAt ?? null } : null,
      testplan: ov.testplan ? { caseIds: ov.testplan.cases.map((c) => c.id) } : null,
    }
  }

  // ── trials ────────────────────────────────────────────────────────────────

  /** Scores of one trial that still wait for at least one human verdict. */
  async function pendingHumanScores(project, trialN) {
    return (await scoresOfTrial(project, trialN))
      .filter((s) => Array.isArray(s.pendingHuman) && s.pendingHuman.length > 0)
  }

  /**
   * One iteration = every human checkpoint on every score card of the latest
   * trial is judged. Until then the creator must not refresh / open a new
   * trial / resume the loop.
   */
  async function assertNoPendingHuman(project) {
    const latest = await latestTrial(project)
    if (latest === null) return
    const pending = await pendingHumanScores(project, latest.n)
    if (pending.length === 0) return
    const items = pending.reduce((n, s) => n + (s.pendingHuman?.length || 0), 0)
    throw bad(
      `实验田 ${latest.n} 还有 ${pending.length} 张分数卡、共 ${items} 个人工检查点没判完；先把这些分打完，才能刷新 / 开新实验田 / 继续迭代。`,
      'human-pending',
    )
  }

  async function openTrial(project, { sync = true, force = false } = {}) {
    // 默认门禁：人工分没打全不自动进入下一轮；force=true 只给「用户明确说
    // 先不打分、直接重测」的显式跳过用（旧实验田与待判分数卡原样保留）。
    if (!force) await assertNoPendingHuman(project)
    if (sync) await syncProject(project, { by: 'creator', note: sync === true ? '' : '' })
    const open = await currentOpenTrial(project)
    if (open !== null) await closeTrial(project, open.n)
    if (project.currentVersion < 1) throw bad('还没有任何版本（先让创造者写出 SKILL.md）', 'no-version')
    const trial = await createTrial(project, { version: project.currentVersion })
    let sessionId = null
    try {
      sessionId = await host.createSession(undefined, 'tester')
    } catch (error) {
      await saveTrial(project, { ...trial, status: 'closed', closedAt: nowIso() })
      throw error
    }
    trial.sessionId = sessionId
    await saveTrial(project, trial)
    try {
      await ensureTesterNotice(host, project, trial)
      await saveTrial(project, trial)
    } catch {
      // round/prompt equivalent retries on first send
    }
    return trial
  }

  async function requireOpenTrial(project) {
    const trial = await currentOpenTrial(project)
    if (trial === null || typeof trial.sessionId !== 'string' || trial.sessionId === '') {
      throw bad('没有进行中的实验田（先 studio_trial_refresh 开一片）', 'no-trial')
    }
    return trial
  }

  /** Send one message into the current trial's tester session. */
  async function testerSend(project, { caseId, text, source = 'creator' } = {}) {
    const value = String(text ?? '').trim()
    if (value === '') throw bad('text is required', 'bad-request')
    const trial = await requireOpenTrial(project)
    const id = String(caseId ?? 'adhoc').trim() || 'adhoc'
    const events = await safeEvents(host, trial.sessionId)
    // Same case while the attempt is still running = next turn of that flow;
    // after a score, sending again starts the next attempt (a new score).
    const entry = startCaseAttempt(trial, id, maxSeq(events))
    let payload = value
    const pending = await ensureTesterNotice(host, project, trial)
    if (pending) payload = `${pending}\n\n---\n\n${value}`
    if (typeof host.send === 'function') await host.send(trial.sessionId, payload)
    else await host.prompt(trial.sessionId, payload)
    await saveTrial(project, trial)
    return { trial: trial.n, caseId: id, source, startedSeq: entry.startedSeq, sent: true }
  }

  async function testerWait(project, { timeoutSec = 300 } = {}) {
    const trial = await requireOpenTrial(project)
    const ms = Math.max(1, Math.min(600, Number(timeoutSec) || 300)) * 1000
    let timedOut = false
    if (typeof host.waitIdle === 'function') {
      try {
        await host.waitIdle(trial.sessionId, ms)
      } catch (error) {
        if (error?.code === 'timeout') timedOut = true
        else throw error
      }
    }
    const events = await safeEvents(host, trial.sessionId)
    const blocks = eventsToBlocks(events)
    return { trial: trial.n, timedOut, reply: lastAssistantText(blocks), blockCount: blocks.length }
  }

  async function testerRead(project, { trialN } = {}) {
    let trial = null
    if (trialN !== undefined && trialN !== null) {
      trial = await loadTrial(project, trialN)
      if (trial === null) throw bad(`trial not found: ${trialN}`, 'no-trial')
    } else {
      trial = await latestTrial(project)
    }
    if (trial === null) return { trial: null, blocks: [], text: '' }
    const events = await safeEvents(host, trial.sessionId)
    return { trial: trial.n, blocks: eventsToBlocks(events), text: eventsToTranscript(events) }
  }

  async function testerStop(project) {
    const trial = await currentOpenTrial(project)
    if (trial === null || typeof trial.sessionId !== 'string' || trial.sessionId === '') return { accepted: false }
    if (typeof host.cancel !== 'function') throw bad('当前宿主不支持停止', 'bad-request')
    const out = await host.cancel(trial.sessionId)
    return { accepted: out?.accepted !== false }
  }

  // ── scores ────────────────────────────────────────────────────────────────

  async function submitScore(project, { caseId, note = '' } = {}) {
    const id = String(caseId ?? '').trim()
    if (id === '') throw bad('caseId is required', 'bad-request')
    const trial = await currentOpenTrial(project)
    if (trial === null || typeof trial.sessionId !== 'string' || trial.sessionId === '') throw bad('没有进行中的实验田', 'no-trial')
    const standard = readStandard(project)
    const agents = agentItems(standard.items).map((it) => ({ id: it.id, text: it.text }))
    if (agents.length === 0) throw bad('标准里没有 agent 检查点，先让创造者写达标标准', 'no-standard')
    const humans = humanItems(standard.items)
    const plan = await readTestplan(project)
    const planCase = plan?.cases?.find((c) => c.id === id) ?? null

    const events = await safeEvents(host, trial.sessionId)
    const existing = await scoresOfTrial(project, trial.n)
    let entry = findCase(trial, id)
    // 这次尝试已经交过卷、又没有新消息：重复交卷直接返回原分，不能造出重复卡片。
    if (entry !== null && entry.status === 'scored' && typeof entry.scoreId === 'string' && entry.scoreId !== '') {
      const previous = await loadScore(project, entry.scoreId)
      if (previous !== null) return previous
    }
    if (entry === null) {
      // 没记录到发送的兜底：从该 case 上一次分数的结尾起算，避免转写重叠。
      const earlier = existing.filter((s) => s.caseId === id)
      const lastOfCase = earlier.length > 0 ? earlier[earlier.length - 1] : null
      const boundary = lastOfCase
        ? (Number.isFinite(lastOfCase.toSeq) ? lastOfCase.toSeq : (Number.isFinite(lastOfCase.anchorSeq) ? lastOfCase.anchorSeq : null))
        : null
      entry = startCaseAttempt(trial, id, boundary)
    }
    const from = entry.startedSeq === null || entry.startedSeq === undefined ? -1 : Number(entry.startedSeq)
    const caseEvents = events.filter((ev) => Number(ev?.seq ?? 0) > from)
    const lastSeq = maxSeq(caseEvents)
    // 锚点 = 这次尝试里最后一条 assistant 输出（多轮流程就是最终交付那条；
    // 单轮重复测就是本次输出那条）。卡片就挂在这条 block 后面。
    const caseBlocks = eventsToBlocks(caseEvents)
    let anchorSeq = null
    for (let i = caseBlocks.length - 1; i >= 0; i -= 1) {
      const block = caseBlocks[i]
      if (block && block.kind === 'assistant' && Number.isFinite(block.seq)) {
        anchorSeq = block.seq
        break
      }
    }
    if (anchorSeq === null) anchorSeq = lastSeq
    let transcript = eventsToTranscript(caseEvents)
    if (transcript.trim() === '') transcript = '（这个 case 还没有任何可读记录。）'

    const attempt = Number.isFinite(entry.attempt) && entry.attempt > 0
      ? entry.attempt
      : existing.filter((s) => s.caseId === id).length + 1
    const scoreId = `t${trial.n}-${id}-${attempt}`
    const dir = scoresDir(project)
    await fs.mkdir(dir, { recursive: true })
    const transcriptPath = path.join(dir, `${scoreId}.transcript.txt`)
    await fs.writeFile(transcriptPath, transcript, 'utf8')

    const { system, prompt } = buildAuditorPrompt({
      standardItems: agents,
      transcript,
      skillName: project.skillName,
      standardFilePath: standardFile(project),
    })
    const raw = await host.llmOnce({ system, prompt })
    const parsed = parseAuditorOutput(raw, agents)
    let notes = parsed.notes ?? ''
    if (transcriptMentionsStandard(transcript) && !/偷看|标准文件/.test(notes)) {
      notes = `审计备注：这一轮记录里出现了读取达标标准文件的行为（偷看了标准）。${notes}`.trim()
    }
    if (typeof note === 'string' && note.trim() !== '') notes = `${notes}\n交卷备注：${note.trim()}`.trim()

    // pending human checkpoints: the case's own list when the plan declares one, else all humans
    let pendingHuman = humans.map((h) => h.id)
    if (planCase && Array.isArray(planCase.humanCheckpoints)) {
      const known = new Set(humans.map((h) => h.id))
      pendingHuman = planCase.humanCheckpoints.filter((h) => known.has(h))
    }

    const score = {
      id: scoreId,
      trial: trial.n,
      caseId: id,
      attempt,
      fromSeq: from,
      toSeq: lastSeq,
      anchorSeq,
      version: trial.version,
      versionLabel: versionLabels(project)[trial.version] || '',
      standardRevision: project.standard?.revision ?? 0,
      agentVerdicts: parsed.verdicts,
      humanVerdicts: [],
      pendingHuman,
      notes,
      passed: parsed.passed,
      total: parsed.total,
      transcriptPath,
      createdAt: nowIso(),
      humanSubmittedAt: null,
    }
    await saveScore(project, score)
    entry = upsertCase(trial, id, { status: 'scored', scoreId, lastSeq, anchorSeq })
    await saveTrial(project, trial)
    if (pendingHuman.length > 0) {
      const loop = await readLoop(project)
      await saveLoop(project, { ...loop, state: 'waiting_human', reason: null })
    }
    return score
  }

  /**
   * Wake message for the creator once EVERY score card of the trial has all
   * human verdicts. Written as an aggregate so the creator sees every verdict
   * and every reason (not only the last card clicked).
   */
  function humanResultText(trialN, scores) {
    const list = Array.isArray(scores) ? scores : []
    const lines = [`【人工检查点已打全】实验田 ${trialN} · 共 ${list.length} 张分数卡`]
    let allPass = list.length > 0
    for (const s of list) {
      const humanPass = s.humanVerdicts.filter((v) => v.result === 'pass').length
      const label = `${s.caseId}${Number.isFinite(s.attempt) && s.attempt > 1 ? ` 第${s.attempt}次` : ''}`
      const pass = scoreAllPass(s)
      if (!pass) allPass = false
      lines.push(`- ${label} · ${s.versionLabel || `v${s.version}`}：agent ${s.passed}/${s.total} 通过；人工 ${humanPass}/${s.humanVerdicts.length} 过 —— ${pass ? '全过' : '未全过'}`)
      for (const v of s.humanVerdicts) {
        const mark = v.result === 'pass' ? '过' : '不过'
        lines.push(`  · ${v.id} ${mark}${v.note ? ` —— 理由：${v.note}` : ''}`)
      }
      if (s.pendingHuman.length > 0) lines.push(`  · 仍待判：${s.pendingHuman.join(' ')}`)
    }
    if (allPass) lines.push('全部分数卡全过。请按灵魂继续：下一条 case，或收尾汇报。')
    else lines.push('有未全过的分数卡。请按上面的理由逐条改 SKILL.md（改标准先问用户），然后 studio_trial_refresh → 重跑测试方案书。人工理由要逐条回应。')
    return lines.join('\n')
  }

  async function scoreHuman(project, { scoreId, items, wake = true } = {}) {
    const id = String(scoreId ?? '').trim()
    if (id === '') throw bad('scoreId is required', 'bad-request')
    const score = await loadScore(project, id)
    if (score === null) throw bad(`score not found: ${id}`, 'not-found')
    const list = Array.isArray(items) ? items : []
    if (list.length === 0) throw bad('items is required', 'bad-request')

    const pending = new Set(score.pendingHuman)
    const byId = new Map(score.humanVerdicts.map((v) => [v.id, v]))
    for (const raw of list) {
      const itemId = typeof raw?.id === 'string' ? raw.id.trim() : ''
      if (itemId === '') throw bad('human verdict id is required', 'bad-request')
      const isPending = pending.has(itemId)
      if (!isPending && !byId.has(itemId)) throw bad(`不是这条分数的待判检查点: ${itemId}`, 'bad-score')
      const result = raw.result === 'pass' ? 'pass' : raw.result === 'fail' ? 'fail' : null
      if (result === null) throw bad(`result must be pass or fail: ${itemId}`, 'bad-score')
      const note = typeof raw.note === 'string' ? raw.note.trim() : ''
      if (result === 'fail' && note === '') throw bad(`判「不过」必须写理由: ${itemId}`, 'bad-score')
      byId.set(itemId, { id: itemId, result, note, at: nowIso() })
      pending.delete(itemId)
    }
    score.humanVerdicts = [...byId.values()]
    score.pendingHuman = [...pending]
    if (score.pendingHuman.length === 0) score.humanSubmittedAt = nowIso()
    const saved = await saveScore(project, score)

    // Only the latest trial drives the loop. Finishing one card is not enough:
    // every score card of this trial must have no pending human checkpoint.
    const latest = await latestTrial(project)
    if (latest === null || latest.n !== saved.trial) return saved
    const stillPending = await pendingHumanScores(project, saved.trial)
    if (stillPending.length > 0) {
      const loop = await readLoop(project)
      if (loop.state === 'running') await saveLoop(project, { ...loop, state: 'waiting_human', reason: null })
      return saved
    }
    const loop = await readLoop(project)
    await saveLoop(project, { ...loop, state: loop.state === 'stopped' ? 'stopped' : 'running', reason: null, lastNudgeAt: Date.now() })
    if (wake && typeof promptCreator === 'function') {
      const fresh = await loadProject(project.id)
      const allScores = await scoresOfTrial(project, saved.trial)
      void promptCreator(host, fresh, humanResultText(saved.trial, allScores)).catch(() => {})
    }
    return saved
  }

  async function scoresFor(project, { trialN, caseId } = {}) {
    let list = await listScores(project)
    if (trialN !== undefined && trialN !== null) list = list.filter((s) => s.trial === Number(trialN))
    if (caseId !== undefined && caseId !== null) list = list.filter((s) => s.caseId === String(caseId))
    return attachScoreAnchors(project, list)
  }

  // ── loop ──────────────────────────────────────────────────────────────────

  const LOOP_ACTIONS = ['pause', 'resume', 'done', 'stop', 'idle']

  async function loopAction(project, action, reason = null) {
    if (!LOOP_ACTIONS.includes(action)) throw bad(`unknown loop action: ${action}`, 'bad-request')
    // 人工分没打全时不许把循环 resume 跑起来（否则又会跳过未判的分数卡）。
    if (action === 'resume') await assertNoPendingHuman(project)
    const map = { pause: 'paused', resume: 'running', done: 'done', stop: 'stopped', idle: 'idle' }
    const loop = await readLoop(project)
    return saveLoop(project, { ...loop, state: map[action], reason: reason ?? loop.reason, lastNudgeAt: action === 'resume' ? 0 : loop.lastNudgeAt })
  }

  // ── watchdog ──────────────────────────────────────────────────────────────

  let ticking = false

  async function tick() {
    if (ticking) return
    ticking = true
    try {
      const projects = await listProjects()
      for (const project of projects) {
        try {
          const loop = await readLoop(project)
          if (loop.state !== 'running') continue
          const latest = await latestTrial(project)
          if (latest !== null && (await pendingHumanScores(project, latest.n)).length > 0) {
            await saveLoop(project, { ...loop, state: 'waiting_human', reason: null })
            continue
          }
          const sid = project.creatorSessionId
          if (typeof sid !== 'string' || sid === '') continue
          if (typeof host.agentRunning === 'function' && host.agentRunning(sid)) continue
          if (Date.now() - (loop.lastNudgeAt || 0) < 4000) continue
          await saveLoop(project, { ...loop, lastNudgeAt: Date.now() })
          const st = await stateSummary(project)
          const hint = JSON.stringify({
            loop: st.loop.state,
            trial: st.trial,
            cases: st.cases,
            pendingHuman: st.latestScores.flatMap((s) => s.pendingHuman),
          })
          const msg = `[host·自动循环] 继续。先调用 studio_state 看进度；按测试方案书与《创造者的灵魂》继续当前步骤。状态：${hint}。如果你在等用户回答（不是人工打分），先调用 studio_loop pause 再结束回合。`
          if (typeof host.send === 'function') void host.send(sid, msg).catch(() => {})
        } catch {
          // one project's failure must not stop the watchdog
        }
      }
    } finally {
      ticking = false
    }
  }

  // ── identity ──────────────────────────────────────────────────────────────

  async function projectForAgent(agentId) {
    if (typeof agentId !== 'string' || agentId === '') return null
    const projects = await listProjects()
    return projects.find((p) => p.creatorSessionId === agentId) ?? null
  }

  async function requireProjectForAgent(agentId) {
    await migrateDrafts()
    const project = await projectForAgent(agentId)
    if (project === null) throw bad('studio_* tools are only available to a skill 创造台 creator session', 'forbidden')
    return project
  }

  // ── HTTP routes ───────────────────────────────────────────────────────────

  route('overview/get', async (body) => {
    const project = await loadOrThrow(body.id)
    return overview(project)
  })

  /**
   * User-driven "skip the pending human verdicts and retest": the old trial
   * and its score cards stay on disk (read-only history); this new trial has
   * no pending work, so wake the creator to run the testplan again.
   */
  async function wakeForForcedRetry(project, trial) {
    const loop = await readLoop(project)
    await saveLoop(project, { ...loop, state: 'running', reason: null, lastNudgeAt: 0 })
    const fresh = await loadProject(project.id)
    const label = versionLabels(fresh)[trial.version] || `v${trial.version}`
    const text = `[host·用户指令] 用户选择先不打分、直接重测：已跳过旧实验田的待判人工分（旧分数保留可回看），新开实验田 ${trial.n}（${label}）。请调用 studio_state 看进度，按测试方案书继续测试；不要再等旧实验田的待判分。`
    void promptCreator(host, fresh, text).catch(() => {})
  }

  route('trial/open', async (body) => {
    const project = await loadOrThrow(body.id)
    const force = body.force === true
    const trial = await openTrial(project, { sync: true, force })
    if (force) await wakeForForcedRetry(project, trial)
    return { trial, view: await overview(project) }
  })

  route('trial/refresh', async (body) => {
    const project = await loadOrThrow(body.id)
    const force = body.force === true
    const trial = await openTrial(project, { sync: true, force })
    if (force) await wakeForForcedRetry(project, trial)
    return { trial, view: await overview(project) }
  })

  route('trial/from-version', async (body) => {
    const project = await loadOrThrow(body.id)
    const n = Number(body.version)
    const exists = (Array.isArray(project.versions) ? project.versions : []).some((v) => v.n === n)
    if (!Number.isFinite(n) || !exists) throw bad(`version not found: ${body.version}`, 'no-version')
    await assertNoPendingHuman(project)
    const restored = await restoreVersionAsNew(project, n, `回退到 ${versionLabels(project)[n] || `v${n}`} 重开试验田`)
    Object.assign(project, await loadProject(project.id))
    const trial = await openTrial(project, { sync: true })
    return { trial, restoredFromVersion: n, version: restored }
  })

  route('trial/close', async (body) => {
    const project = await loadOrThrow(body.id)
    const open = await currentOpenTrial(project)
    if (open === null) return { closed: false }
    await closeTrial(project, open.n)
    return { closed: true, n: open.n }
  })

  route('trial/list', async (body) => {
    const project = await loadOrThrow(body.id)
    return { trials: await listTrials(project) }
  })

  route('trial/blocks', async (body) => {
    const project = await loadOrThrow(body.id)
    const trialN = body.trial !== undefined && body.trial !== null ? Number(body.trial) : null
    let trial = trialN !== null ? await loadTrial(project, trialN) : await latestTrial(project)
    if (trial === null) return { trial: null, live: false, blocks: [], text: '' }
    const events = await safeEvents(host, trial.sessionId)
    const live = events.length > 0
    const blocks = live ? eventsToBlocks(events) : []
    const text = live ? eventsToTranscript(events) : ''
    return { trial: compactTrial(trial), live, blocks, text }
  })

  route('tester/send', async (body) => {
    const project = await loadOrThrow(body.id)
    const text = String(body.text ?? '').trim()
    if (text === '') throw bad('text is required', 'bad-request')
    const open = await currentOpenTrial(project)
    if (open === null) throw bad('没有进行中的实验田', 'no-trial')
    const loop = await readLoop(project)
    if (loop.state === 'running') await saveLoop(project, { ...loop, state: 'paused', reason: 'user' })
    const out = await testerSend(project, { caseId: body.caseId ?? 'adhoc', text, source: 'user' })
    return out
  })

  route('tester/stop', async (body) => {
    const project = await loadOrThrow(body.id)
    return testerStop(project)
  })

  route('score/list', async (body) => {
    const project = await loadOrThrow(body.id)
    return { scores: await scoresFor(project, { trialN: body.trial, caseId: body.caseId }) }
  })

  route('score/submit', async (body) => {
    const project = await loadOrThrow(body.id)
    const score = await submitScore(project, { caseId: body.caseId, note: body.note })
    return { score }
  })

  route('score/human', async (body) => {
    const project = await loadOrThrow(body.id)
    const score = await scoreHuman(project, { scoreId: body.scoreId, items: body.items, wake: body.wake !== false })
    return { score }
  })

  route('loop/state', async (body) => {
    const project = await loadOrThrow(body.id)
    return { loop: await readLoop(project) }
  })

  route('loop/action', async (body) => {
    const project = await loadOrThrow(body.id)
    const action = String(body.action ?? '')
    const loop = await loopAction(project, action, typeof body.reason === 'string' ? body.reason : null)
    return { loop }
  })

  route('memory/list', async (body) => {
    const project = body.id ? await loadOrThrow(body.id) : null
    return { memory: await listMemory(project) }
  })

  route('memory/add', async (body) => {
    const project = body.id ? await loadOrThrow(body.id) : null
    const scope = body.scope === 'project' ? 'project' : 'global'
    if (scope === 'project' && !project) throw bad('id is required for project memory', 'bad-id')
    const entry = await addMemory(project, { scope, text: body.text, source: 'user' })
    return { entry }
  })

  route('memory/update', async (body) => {
    const project = body.id ? await loadOrThrow(body.id) : null
    const scope = body.scope === 'project' ? 'project' : 'global'
    if (scope === 'project' && !project) throw bad('id is required for project memory', 'bad-id')
    const entry = await updateMemory(project, { scope, id: body.entryId, text: body.text })
    return { entry }
  })

  route('memory/delete', async (body) => {
    const project = body.id ? await loadOrThrow(body.id) : null
    const scope = body.scope === 'project' ? 'project' : 'global'
    if (scope === 'project' && !project) throw bad('id is required for project memory', 'bad-id')
    const out = await deleteMemory(project, { scope, id: body.entryId })
    return out
  })

  route('contract/get', async (body) => {
    const project = await loadOrThrow(body.id)
    return { contract: await readContract(project) }
  })

  route('testplan/get', async (body) => {
    const project = await loadOrThrow(body.id)
    return { testplan: await readTestplan(project) }
  })

  // ── creator tools ─────────────────────────────────────────────────────────

  function toolText(value) {
    return typeof value === 'string' ? value : JSON.stringify(value)
  }

  function makeOutput() {
    return {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: toolText(value) }],
    }
  }

  const jsonResult = (value) => toolText(value)

  const toolDefs = [
    {
      name: 'studio_state',
      description: '查看 skill 创造台当前进度：版本、自动循环状态、实验田、测试 case、最近分数与待判人工检查点。自动循环每一步开头先调它。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        return jsonResult(await stateSummary(project))
      },
      presentCall: () => ({ card: 'generic', title: 'Studio state', kind: 'read' }),
    },
    {
      name: 'studio_trial_refresh',
      description: '刷新试验田：把当前 skill 文件同步成新版本（有改动才记）→ 关旧实验田 → 用新版本开一个新的试验会话并注入冻结须知。改完 skill 后必须调用它。存在未判人工分时默认被拒；只有用户明确说「先不打分 / 跳过待判 / 直接重测」时才能传 force:true（旧实验田与待判分数卡会保留可回看）。',
      parameters: { type: 'object', properties: { force: { type: 'boolean', description: '用户明确说先不打分、直接重测时传 true' } }, additionalProperties: false },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        const trial = await openTrial(project, { sync: true, force: args?.force === true })
        return jsonResult({ ok: true, trial: { n: trial.n, version: trial.version, sessionId: trial.sessionId }, versionLabel: versionLabels(project)[trial.version] || '', currentVersion: project.currentVersion })
      },
      presentCall: () => ({ card: 'generic', title: '刷新试验田', kind: 'other' }),
    },
    {
      name: 'studio_trial_open',
      description: '用当前版本开一片新的实验田（不先同步文件）；已有进行中的实验田会被关闭。存在未判人工分时默认被拒；只有用户明确说「先不打分 / 跳过待判 / 直接重测」时才能传 force:true。',
      parameters: { type: 'object', properties: { force: { type: 'boolean', description: '用户明确说先不打分、直接重测时传 true' } }, additionalProperties: false },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        const trial = await openTrial(project, { sync: false, force: args?.force === true })
        return jsonResult({ ok: true, trial: { n: trial.n, version: trial.version, sessionId: trial.sessionId } })
      },
      presentCall: () => ({ card: 'generic', title: '开实验田', kind: 'other' }),
    },
    {
      name: 'studio_trial_close',
      description: '关闭当前实验田（不开新的）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        const open = await currentOpenTrial(project)
        if (open === null) return jsonResult({ closed: false })
        await closeTrial(project, open.n)
        return jsonResult({ closed: true, n: open.n })
      },
      presentCall: () => ({ card: 'generic', title: '关闭实验田', kind: 'other' }),
    },
    {
      name: 'studio_tester_send',
      description: '给当前实验田发一条消息（测试词或应答）。必须带 caseId（这条消息属于测试方案书的哪条 case；自由对话可用 adhoc）。',
      parameters: {
        type: 'object',
        properties: {
          caseId: { type: 'string', description: '测试方案书里的 case id，例如 T1' },
          text: { type: 'string', description: '发给试验田的内容' },
        },
        required: ['caseId', 'text'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        const out = await testerSend(project, { caseId: args?.caseId, text: args?.text, source: 'creator' })
        return jsonResult(out)
      },
      presentCall: (args) => ({ card: 'generic', title: `发给试验田 · ${args?.caseId ?? ''}`, kind: 'other' }),
    },
    {
      name: 'studio_tester_wait',
      description: '等当前实验田回合结束（idle），返回它这一轮的 assistant 回复文本。timeoutSec 默认 300（最多 600）。',
      parameters: {
        type: 'object',
        properties: { timeoutSec: { type: 'number', description: '超时秒数，默认 300' } },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        return jsonResult(await testerWait(project, { timeoutSec: args?.timeoutSec }))
      },
      presentCall: () => ({ card: 'generic', title: '等试验田回复', kind: 'read' }),
    },
    {
      name: 'studio_tester_read',
      description: '读实验田记录（结构化 blocks）。不传 trial 就读最新/当前实验田。',
      parameters: {
        type: 'object',
        properties: { trial: { type: 'number', description: '实验田编号（可省略）' } },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        return jsonResult(await testerRead(project, { trialN: args?.trial }))
      },
      presentCall: () => ({ card: 'generic', title: '读试验田', kind: 'read' }),
    },
    {
      name: 'studio_tester_stop',
      description: '取消试验田当前回合（卡死、要重来时用）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        return jsonResult(await testerStop(project))
      },
      presentCall: () => ({ card: 'generic', title: '停止试验田回合', kind: 'other' }),
    },
    {
      name: 'studio_score_submit',
      description: '交卷：给一个已完成流程的测试 case 打分。审计员判 agent 检查点；人工检查点挂「待你判」。',
      parameters: {
        type: 'object',
        properties: {
          caseId: { type: 'string', description: '测试 case id' },
          note: { type: 'string', description: '为什么现在交卷（一句）' },
        },
        required: ['caseId'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        const score = await submitScore(project, { caseId: args?.caseId, note: args?.note })
        return jsonResult({
          scoreId: score.id,
          caseId: score.caseId,
          passed: score.passed,
          total: score.total,
          pendingHuman: score.pendingHuman,
          agentVerdicts: score.agentVerdicts,
          notes: score.notes,
        })
      },
      presentCall: (args) => ({ card: 'generic', title: `交卷 · ${args?.caseId ?? ''}`, kind: 'read' }),
    },
    {
      name: 'studio_scores',
      description: '读分数（agent 判定 + 人工判定与理由）。可按 trial / caseId 过滤。',
      parameters: {
        type: 'object',
        properties: {
          trial: { type: 'number' },
          caseId: { type: 'string' },
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        return jsonResult({ scores: await scoresFor(project, { trialN: args?.trial, caseId: args?.caseId }) })
      },
      presentCall: () => ({ card: 'generic', title: '读分数', kind: 'read' }),
    },
    {
      name: 'studio_loop',
      description: '自动循环控制：pause / resume / done / stop。用户介入时 host 会先暂停；继续必须显式 resume。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['pause', 'resume', 'done', 'stop'], description: 'pause 暂停；resume 继续；done 完成；stop 停止' },
          reason: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        const loop = await loopAction(project, String(args?.action ?? ''), typeof args?.reason === 'string' ? args.reason : null)
        return jsonResult({ loop })
      },
      presentCall: (args) => ({ card: 'generic', title: `循环 · ${args?.action ?? ''}`, kind: 'other' }),
    },
    {
      name: 'studio_memory_add',
      description: '写一条创造者记忆（用户说「记住……」时用）。text 压成一句（≤80 字）；scope 缺省 global，涉及当前项目才用 project。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          scope: { type: 'string', enum: ['global', 'project'] },
        },
        required: ['text'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        const entry = await addMemory(project, { scope: args?.scope === 'project' ? 'project' : 'global', text: args?.text, source: 'creator' })
        return jsonResult({ entry })
      },
      presentCall: () => ({ card: 'generic', title: '记住一条', kind: 'other' }),
    },
    {
      name: 'studio_memory_list',
      description: '看创造者记忆（全局 + 项目）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, exec) => {
        const project = await requireProjectForAgent(exec?.agent?.id)
        return jsonResult(await listMemory(project))
      },
      presentCall: () => ({ card: 'generic', title: '看记忆', kind: 'read' }),
    },
  ]

  function registerTools(tools) {
    if (!tools || typeof tools.register !== 'function') return []
    const disposers = []
    for (const def of toolDefs) {
      const definition = {
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        output: makeOutput(),
        execute: def.execute,
        ...(typeof def.presentCall === 'function' ? { presentCall: def.presentCall } : {}),
      }
      try {
        disposers.push(tools.register(definition))
      } catch (error) {
        // A failed tool registration must not take the studio down.
        // eslint-disable-next-line no-console
        console.error(`[skill-studio] register tool ${def.name} failed:`, error instanceof Error ? error.message : error)
      }
    }
    return disposers
  }

  return {
    routes,
    registerTools,
    tick,
    overview,
    stateSummary,
    openTrial,
    testerSend,
    testerWait,
    testerRead,
    testerStop,
    submitScore,
    scoreHuman,
    scoresFor,
    loopAction,
  }
}
