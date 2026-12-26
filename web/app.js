/* skill 创造台 — UI app. Talks to /api/skill-studio/* and renders the two-pane studio. */
const API = '/api/skill-studio'
const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c])

const S = {
  projects: [],
  currentId: null,
  settings: {},
  defaultModel: null,
  project: null,
  report: null,
  lastReport: null,
  versionLabels: {},
  score: null,
  gate: null,
  creatorBlocks: [],
  creatorSeen: 0,
  creatorError: null,
  creatorStartedAt: null,
  snippets: new Map(),
  roundBlocks: [],
  roundText: '',
  roundSeen: 0,
  viewRound: null,
  v2: null,
  memory: { global: [], project: [] },
  scoreDrafts: {},
  standardOpen: false,
  originalChanged: false,
  busy: { creator: false, accept: false, round: false, trial: false, file: false, publish: false },
  drafts: { creator: '', tester: '' },
  files: { tree: [], path: null, content: '', saved: '' },
  inventory: [],
  historyQuery: '',
  publish: null,
  reportSeenKey: null,
  paneSwap: false,
  paneGrow: [1, 1],
  modalConfirm: null,
}

/* ── helpers ───────────────────────────────────────────── */

async function api(name, body = {}) {
  const res = await fetch(`${API}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  let json = null
  try {
    json = await res.json()
  } catch {
    json = null
  }
  if (!json || json.ok !== true) {
    const err = new Error(json?.message || `请求失败（${res.status}）`)
    err.code = json?.code || 'http'
    throw err
  }
  return json.value
}

function toast(message, isErr = false) {
  const root = $('#toast-root')
  const el = document.createElement('div')
  el.className = `toast${isErr ? ' err' : ''}`
  el.textContent = message
  root.appendChild(el)
  setTimeout(() => el.remove(), isErr ? 5200 : 3200)
}

function fmtTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function autoGrow(ta) {
  if (!ta) return
  ta.style.height = 'auto'
  ta.style.height = `${Math.min(120, ta.scrollHeight)}px`
}

/** Display label for a version number (semver-ish, from the server). */
function vlab(n) {
  return (S.versionLabels && S.versionLabels[n]) || `v${n}`
}

function openRoundOf(project) {
  const list = (project?.rounds || []).filter((r) => r?.status === 'open')
  if (list.length === 0) return null
  return list.reduce((best, r) => (r.n > best.n ? r : best))
}

function latestRoundOf(project) {
  const list = [...(project?.rounds || [])].sort((a, b) => b.n - a.n)
  return list[0] || null
}

function findRound(project, n) {
  return (project?.rounds || []).find((r) => r.n === n) || null
}

function currentStep() {
  const p = S.project
  if (!p) return ''
  if (S.busy.accept || S.busy.trial) return '判'
  if ((p.currentVersion || 0) < 1) return '写'
  const v2 = S.v2
  if (v2?.loop?.state === 'waiting_human') return '判'
  const view = v2?.view
  if (view) return view.total > 0 && view.passed === view.total ? '发' : '改'
  if (openRoundOf(p)) return '试'
  if (S.report && S.score?.aligned) {
    return S.score.total > 0 && S.score.passed === S.score.total ? '发' : '改'
  }
  return '试'
}

/* ── loading ───────────────────────────────────────────── */

async function init() {
  try {
    S.paneSwap = localStorage.getItem('ss:swap') === '1'
  } catch {
    S.paneSwap = false
  }
  bindEvents()
  try {
    const st = await api('state')
    S.projects = st.projects || []
    S.currentId = st.currentId
    S.settings = st.settings || {}
    S.defaultModel = st.defaultModel || null
    if (S.currentId && S.projects.some((p) => p.id === S.currentId)) {
      await loadProject(S.currentId)
    } else {
      clearProject()
    }
  } catch (err) {
    toast(err.message, true)
    clearProject()
  }
  setInterval(() => { pollTrial(); pollCreator(); pollOpenFile() }, 2500)
  setInterval(() => {
    const el = document.getElementById('thinking-time')
    if (el && S.busy.creator) {
      el.textContent = `已等 ${Math.max(1, Math.round((Date.now() - (S.creatorStartedAt || Date.now())) / 1000))}s`
    }
  }, 1000)
}

async function loadProject(id, { remember = true } = {}) {
  const v = await api('project/get', { id })
  S.project = v.project
  S.report = v.report
  S.lastReport = v.lastReport || null
  S.versionLabels = v.versionLabels || {}
  S.score = v.score
  S.gate = v.gate
  S.currentId = id
  if (remember) {
    await api('project/current', { id }).catch(() => {})
  }
  const open = openRoundOf(S.project)
  const latest = latestRoundOf(S.project)
  S.viewRound = (open ?? latest)?.n ?? null
  S.v2 = await api('overview/get', { id }).catch(() => null)
  S.viewRound = S.v2?.trial?.n ?? S.viewRound
  S.creatorSeen = 0
  S.roundSeen = 0
  S.reportSeenKey = null
  S.standardOpen = false
  S.originalChanged = false
  S.files = { tree: [], path: null, content: '', saved: '' }
  S.drafts = { creator: '', tester: '' }
  S.creatorError = null
  $('#creator-input').value = ''
  $('#tester-input').value = ''
  await refreshTranscripts()
  await checkOriginal()
  renderAll()
  const st = await api('state').catch(() => null)
  if (st) {
    S.projects = st.projects || []
    S.settings = st.settings || {}
    S.defaultModel = st.defaultModel || null
  }
  renderHistoryLists()
}

async function refreshProject({ keepView = false } = {}) {
  if (!S.project) return
  const v = await api('project/get', { id: S.project.id })
  S.project = v.project
  S.report = v.report
  S.lastReport = v.lastReport || null
  S.versionLabels = v.versionLabels || {}
  S.score = v.score
  S.gate = v.gate
  S.v2 = await api('overview/get', { id: S.project.id }).catch(() => null)
  if (!keepView) {
    const open = openRoundOf(S.project)
    const latest = latestRoundOf(S.project)
    S.viewRound = S.v2?.trial?.n ?? (open ?? latest)?.n ?? null
  }
  await refreshTranscripts()
  renderAll()
  const st = await api('state').catch(() => null)
  if (st) {
    S.projects = st.projects || []
    S.settings = st.settings || {}
    S.defaultModel = st.defaultModel || null
  }
  renderHistoryLists()
}

async function refreshTranscripts() {
  const id = S.project?.id
  if (!id) return
  const c = await api('creator/transcript', { id }).catch(() => null)
  if (c) S.creatorBlocks = c.blocks || []
  if (S.viewRound != null) {
    const b = await api('trial/blocks', { id, trial: S.viewRound }).catch(() => null)
    if (b) {
      S.roundBlocks = b.blocks || []
      S.roundText = b.text || ''
    }
  } else {
    S.roundBlocks = []
    S.roundText = ''
  }
}

async function checkOriginal() {
  S.originalChanged = false
  if (!S.project) return
  if (S.project.origin?.type !== 'existing' || S.project.origin?.movedOut === true) return
  try {
    const v = await api('project/original-status', { id: S.project.id })
    S.originalChanged = v?.changed === true
    S.originalName = v?.originalName || S.project.origin?.originalName || ''
  } catch {
    S.originalChanged = false
  }
}

function clearProject() {
  S.project = null
  S.report = null
  S.lastReport = null
  S.versionLabels = {}
  S.score = null
  S.gate = null
  S.creatorBlocks = []
  S.roundBlocks = []
  S.roundText = ''
  S.viewRound = null
  S.viewScores = null
  S.v2 = null
  S.currentId = null
  S.originalChanged = false
  renderAll()
}

/* ── rendering ─────────────────────────────────────────── */

function renderAll() {
  renderTopbar()
  renderMainVisible()
  if (!S.project) return
  renderCreatorHead()
  renderCreatorNotice()
  renderCreatorStream()
  renderTesterHead()
  renderTesterStream()
  renderTesterControls()
}

function renderTopbar() {
  const p = S.project
  const steps = ['写', '试', '判', '改', '发']
  const cur = currentStep()
  $('#flow').innerHTML = steps
    .map((s, i) => `<span class="flow-step${s === cur ? ' on' : ''}">${s}</span>${i < 4 ? '<span class="flow-arrow" aria-hidden="true">›</span>' : ''}`)
    .join('')

  const meta = []
  if (p) {
    meta.push(`<button class="meta-btn" type="button" data-action="versions" title="版本档案">${esc(p.displayName)} · ${vlab(p.currentVersion || 0)}</button>`)
    meta.push('<span class="sep">·</span>')
    meta.push(p.status === 'published'
      ? `<span class="pill blue">已发布 ${vlab(p.publishedVersion ?? p.currentVersion)}</span>`
      : '<span title="草稿在项目隔离区，发布后才进本机技能库">草稿 · 隔离区</span>')
    meta.push('<span class="sep">·</span>')
    const v2view = S.v2?.view
    if (v2view) {
      meta.push(`<button class="meta-btn" type="button" data-action="scroll-report" title="最近一次交卷的通过数">${v2view.passed}/${v2view.total}</button>`)
    } else if (S.score?.aligned) {
      meta.push(`<button class="meta-btn" type="button" data-action="scroll-report" title="最近一份验收报告">${S.score.passed}/${S.score.total}</button>`)
    } else {
      meta.push('<span>还没试过</span>')
    }
    const loopState = S.v2?.loop?.state
    const loopLabel = { running: '自动循环中', waiting_human: '待你判', paused: '已暂停', stopped: '已停止', done: '已完成' }[loopState]
    if (loopLabel) {
      meta.push('<span class="sep">·</span>')
      meta.push(`<span class="loop-pill${loopState === 'running' ? ' on' : ''}">${loopLabel}</span>`)
    }
  }
  $('#top-meta').innerHTML = meta.join('')

  const has = Boolean(p)
  $('#btn-swap').disabled = !has
  $('#btn-publish').disabled = !has
  $('#btn-files').disabled = !has
}

function renderMainVisible() {
  const has = Boolean(S.project)
  $('#empty').hidden = has
  $('#creator').hidden = !has
  $('#tester').hidden = !has
  $('#splitter').hidden = !has
  $('#main').classList.toggle('is-swapped', S.paneSwap)
  $('#creator').style.flexGrow = String(S.paneGrow[0])
  $('#tester').style.flexGrow = String(S.paneGrow[1])
}

function renderCreatorHead() {
  const p = S.project
  if (!p) return
  const state = $('#creator-state')
  state.textContent = p.status === 'published' ? `已发布 ${vlab(p.publishedVersion ?? p.currentVersion)}` : '草稿 · 隔离区'
  state.classList.toggle('blue', p.status === 'published')

  const items = p.standard?.items || []
  const sc = S.v2?.view || null
  const legacy = S.score
  $('#standard-summary').textContent = sc
    ? `达标标准 · ${items.length} 条 · ${sc.passed}/${sc.total} 通过`
    : legacy?.aligned
      ? `达标标准 · ${items.length} 条 · ${legacy.passed}/${legacy.total} 通过`
      : `达标标准 · ${items.length} 条`
  $('#standard-toggle').setAttribute('aria-expanded', S.standardOpen ? 'true' : 'false')
  const list = $('#standard-list')
  list.hidden = !S.standardOpen
  if (S.standardOpen) renderStandardList()
}

function renderStandardList() {
  const items = S.project?.standard?.items || []
  const verdicts = (S.v2?.view ? S.v2.view.verdicts : null) || S.score?.verdicts || {}
  $('#standard-list').innerHTML = items.length
    ? items
        .map((it) => {
          const r = verdicts[it.id]
          const mark = r === 'pass' ? '✓' : r === 'fail' ? '✗' : '—'
          const cls = r === 'pass' ? 'pass' : r === 'fail' ? 'fail' : r === 'unknown' ? 'unknown' : 'none'
          const kind = it.kind === 'human' ? ' human' : ''
          return `<div class="standard-row"><span class="mark ${cls}" aria-label="${r === 'pass' ? '通过' : r === 'fail' ? '未通过' : '未判'}">${mark}</span><span class="id">${esc(it.id)}</span><span class="txt">${esc(it.text)}${it.kind === 'human' ? '<span class="cp-tag">人判</span>' : ''}</span></div>`
        })
        .join('')
    : '<div class="chat-empty">还没有达标标准。对创造者说「先拟标准」。</div>'
}

function renderCreatorNotice() {
  const el = $('#creator-notice')
  if (!S.project) {
    el.hidden = true
    return
  }
  if (S.originalChanged) {
    el.hidden = false
    el.innerHTML = `原版 skill 的文件被改动过（体检前的底是 v1）<button class="link-btn" type="button" data-action="restore-original">还原原版</button>`
  } else {
    el.hidden = true
    el.innerHTML = ''
  }
}

function extractExperiment(text) {
  const raw = String(text || '')
  const fence = raw.match(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/)
  if (fence && fence[1].trim()) return fence[1].trim()
  const idx = raw.indexOf('实验输入')
  if (idx >= 0) {
    const rest = raw.slice(idx).replace(/^[^\n]*\n?/, '').trim()
    if (rest) return rest
  }
  return ''
}

function blockHtml(b, isNew, opts = {}) {
  if (!b) return ''
  if (b.kind === 'user') {
    return `<div class="msg user${isNew ? ' is-new' : ''}"><div class="bubble user">${esc(b.text)}</div></div>`
  }
  if (b.kind === 'assistant') {
    let extra = ''
    if (opts.who === 'creator') {
      const snippet = extractExperiment(b.text)
      if (snippet) {
        const key = `sp-${opts.idx}-${b.seq ?? 0}`
        S.snippets.set(key, snippet)
        extra = `<div class="msg-actions"><button class="link-btn" type="button" data-action="send-tester" data-snippet="${esc(key)}">发到试验田</button></div>`
      }
    }
    return `<div class="msg assistant${isNew ? ' is-new' : ''}"><div class="bubble assistant">${esc(b.text)}${extra}</div></div>`
  }
  if (b.kind === 'tool') {
    if (b.name === 'ask_user_question' && !b.done) {
      const card = askQuestionHtml(b, opts)
      if (card) return card
    }
    const args = String(b.args || '').replace(/\s+/g, ' ').slice(0, 140)
    const state = b.failed
      ? '<span class="tool-state fail">失败</span>'
      : b.done
        ? '<span class="tool-state">完成</span>'
        : '<span class="tool-state">进行中…</span>'
    const result = b.result ? `<pre class="tool-result">${esc(b.result)}</pre>` : ''
    return `<details class="tool-row${isNew ? ' is-new' : ''}"><summary>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 9l-3 3 3 3"/><path d="M16 9l3 3-3 3"/></svg>
      <span class="tool-name">${esc(b.name || 'tool')}</span>
      <span class="tool-args">${esc(args)}</span>${state}</summary>${result}</details>`
  }
  return ''
}

/** A pending ask_user_question tool call: this studio can't answer DSH's question UI, so it blocks. */
function askQuestionHtml(b, opts = {}) {
  const who = opts.who === 'tester' ? '试验田' : '创造者'
  return `<div class="q-card q-card-blocked">
    <div class="q-title">${who}调用了 ask_user_question，工位接不住这个提问</div>
    <div class="q-text">这一回合会一直等下去。点下面按钮停掉它，再让${who}用普通文字把问题问出来。</div>
    <div class="q-actions"><button class="tbtn primary small" type="button" data-action="stop-creator">停止这一回合</button></div>
  </div>`
}

function reportCardHtml(fresh, stale = false) {
  const r = stale ? S.lastReport : S.report
  if (!r) return ''
  const standardItems = Array.isArray(r.standardItems) && r.standardItems.length > 0
    ? r.standardItems
    : (S.project?.standard?.items || [])
  const byId = new Map(standardItems.map((it) => [it.id, it]))
  const verdicts = Array.isArray(r.verdicts) ? r.verdicts : []
  const total = Number.isFinite(r.total) ? r.total : verdicts.length
  const passed = Number.isFinite(r.passed) ? r.passed : verdicts.filter((v) => v.result === 'pass').length
  const pct = total > 0 ? Math.round((passed / total) * 100) : 0
  const offset = Math.max(0, 100 - pct)

  const rows = verdicts
    .map((v, i) => {
      const text = byId.get(v.id)?.text || v.id
      const res = v.result === 'pass' ? 'pass' : v.result === 'fail' ? 'fail' : 'unknown'
      const resLabel = res === 'pass' ? '通过' : res === 'fail' ? '未通过' : '判不了'
      const resCls = res === 'pass' ? 'pass' : res === 'fail' ? 'fail' : 'unknown'
      const mark = res === 'pass'
        ? `<svg class="v-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--ok)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path pathLength="1" d="M5 12.6l4.4 4.4L19 6.6"/></svg>`
        : res === 'fail'
          ? `<svg class="v-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path pathLength="1" d="M6 6l12 12"/><path pathLength="1" d="M18 6L6 18"/></svg>`
          : `<svg class="v-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--warn)" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path pathLength="1" d="M5 12h14"/></svg>`
      const evidence = v.evidence ? `<details class="v-ev"><summary>看证据</summary><span class="v-evidence">${esc(v.evidence)}</span></details>` : ''
      return `<div class="verdict" style="--i:${i}">${mark}<span class="v-txt">${esc(text)}${evidence}</span><span class="v-res ${resCls}">${resLabel}</span></div>`
    })
    .join('')

  const notes = r.notes ? `<div class="report-notes">${esc(r.notes)}</div>` : ''
  const canVariant = S.project?.origin?.type === 'existing' && S.project?.origin?.movedOut !== true

  return `<div class="report-card${fresh ? ' is-new' : ''}" id="report-card">
    <div class="report-head">
      <div>
        <div class="report-title">第 ${r.round} 轮验收报告</div>
        <div class="report-sub">用 ${vlab(r.version)} · ${total} 条标准</div>
      </div>
      <div class="score" aria-label="${passed}/${total} 通过">
        <svg width="68" height="68" viewBox="0 0 68 68" aria-hidden="true">
          <circle class="score-ring-track" cx="34" cy="34" r="29" fill="none" stroke-width="4"/>
          <circle class="score-ring" cx="34" cy="34" r="29" fill="none" stroke-width="4" pathLength="100" style="stroke-dashoffset:${offset}"/>
        </svg>
        <span class="score-num">${passed}</span><span class="score-total">/${total}</span>
      </div>
    </div>
    ${stale ? `<div class="report-stale">当前版本已是 ${vlab(S.project.currentVersion)}，下面这份是 ${vlab(r.version)} 的旧报告，仅供翻看。</div>` : ''}
    <div class="verdicts">${rows}</div>
    ${notes}
    <div class="report-foot">
      <button class="link-btn" type="button" data-action="view-round" data-round="${r.round}">看这轮试验记录</button>
      <button class="link-btn" type="button" data-action="open-files">看 ${vlab(r.version)} 的 skill</button>
      ${canVariant ? '<button class="link-btn" type="button" data-action="make-variant">做个变种</button>' : ''}
    </div>
  </div>`
}

function setStream(el, html) {
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
  el.innerHTML = html
  if (nearBottom) el.scrollTop = el.scrollHeight
}

function scrollStreamBottom(id) {
  const el = document.getElementById(id)
  if (el) el.scrollTop = el.scrollHeight
}

function renderCreatorStream() {
  const el = $('#creator-stream')
  const blocks = S.creatorBlocks
  const parts = blocks.map((b, i) => blockHtml(b, i >= S.creatorSeen, { who: 'creator', idx: i }))
  let reportHtml = ''
  const shownReport = S.report || S.lastReport
  if (shownReport) {
    const key = `${shownReport.round}:${shownReport.version}:${shownReport.standardRevision}:${shownReport.id}:${S.report ? 'aligned' : 'stale'}`
    const fresh = key !== S.reportSeenKey
    S.reportSeenKey = key
    reportHtml = reportCardHtml(fresh, !S.report)
  }
  S.creatorSeen = blocks.length
  const thinking = S.busy.creator
    ? `<div class="msg assistant is-new"><div class="bubble assistant thinking"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>创造者在写…<span class="thinking-time" id="thinking-time"></span></div></div>`
    : ''
  const error = S.creatorError
    ? `<div class="msg assistant is-new"><div class="bubble error">${esc(S.creatorError)}</div></div>`
    : ''
  const empty = '<div class="chat-empty">说说你想做个什么 skill；创造者会先问清用途、触发场景和验收期望，再动笔。</div>'
  // The report lands in the middle of the stream: creator work before it, the
  // creator's reaction to the report after it. Splice it in by timestamp so
  // the reply is not hidden above the card.
  const reportAt = shownReport ? Date.parse(shownReport.createdAt || '') : NaN
  let insertAt = parts.length
  if (reportHtml && Number.isFinite(reportAt)) {
    const idx = blocks.findIndex((b) => Number.isFinite(b.time) && b.time > reportAt)
    if (idx >= 0) insertAt = idx
  }
  if (reportHtml) parts.splice(insertAt, 0, reportHtml)
  setStream(el, parts.join('') + thinking + error || empty)
}

function trialSummaryOf(n) {
  return (S.v2?.trials || []).find((t) => t.n === n) || null
}

/** 分数卡（case 的最后一条回复之后插进去）。 */
function scoreCardHtml(score) {
  if (!score) return ''
  const items = S.v2?.standardItems || []
  const byId = new Map(items.map((it) => [it.id, it]))
  const agentRows = (score.agentVerdicts || [])
    .map((v) => {
      const it = byId.get(v.id)
      const mark = v.result === 'pass' ? '✓' : v.result === 'fail' ? '✗' : '?'
      const cls = v.result === 'pass' ? 'pass' : v.result === 'fail' ? 'fail' : 'unknown'
      return `<details class="sc-row"><summary><span class="mark ${cls}">${mark}</span><span class="id">${esc(v.id)}</span> ${esc(it ? it.text : '')}</summary><div class="sc-evidence">${esc(v.evidence || '（无证据）')}</div></details>`
    })
    .join('')
  const humanIds = []
  for (const hid of [...(score.pendingHuman || []), ...(score.humanVerdicts || []).map((h) => h.id)]) {
    if (!humanIds.includes(hid)) humanIds.push(hid)
  }
  const humanRows = humanIds
    .map((hid) => {
      const it = byId.get(hid)
      const hv = (score.humanVerdicts || []).find((h) => h.id === hid)
      const title = `<span class="id">${esc(hid)}</span> ${esc(it ? it.text : '')}`
      if (hv) {
        const ok = hv.result === 'pass'
        return `<div class="sc-human-row"><span class="mark ${ok ? 'pass' : 'fail'}">${ok ? '过' : '不过'}</span>${title}${hv.note ? `<div class="sc-reason">理由：${esc(hv.note)}</div>` : ''}</div>`
      }
      const key = `${score.id}:${hid}`
      return `<div class="sc-human-row pending" data-hid="${esc(hid)}" data-score-id="${esc(score.id)}">
        <div class="sc-human-title"><span class="mark pending">待判</span>${title}</div>
        <div class="sc-human-actions">
          <button class="tbtn small" type="button" data-action="human-score" data-result="pass" data-score-id="${esc(score.id)}" data-hid="${esc(hid)}">过</button>
          <button class="tbtn small" type="button" data-action="human-score" data-result="fail" data-score-id="${esc(score.id)}" data-hid="${esc(hid)}">不过</button>
        </div>
        <textarea class="sc-reason-input" data-note-key="${esc(key)}" rows="1" placeholder="打分理由（判「不过」必填）">${esc(S.scoreDrafts[key] || '')}</textarea>
      </div>`
    })
    .join('')
  const pending = (score.pendingHuman || []).length
  const humanPass = (score.humanVerdicts || []).filter((v) => v.result === 'pass').length
  const humanTotal = (score.humanVerdicts || []).length + pending
  const attempt = Number.isFinite(score.attempt) && score.attempt > 0 ? score.attempt : null
  const attemptTag = attempt !== null ? `<span class="score-attempt">第 ${attempt} 次交卷</span>` : ''
  return `<div class="score-card" id="score-${esc(score.id)}">
    <div class="score-head">
      <span class="score-case">${esc(score.caseId)}${attemptTag}</span>
      <span class="score-meta">agent ${score.passed}/${score.total} · 人工 ${humanPass}/${humanTotal}${pending ? ` · 待你判 ${pending}` : ''}</span>
    </div>
    <div class="score-body">
      ${agentRows ? `<div class="sc-agent">${agentRows}</div>` : ''}
      ${humanRows ? `<div class="sc-human">${humanRows}</div>` : ''}
      ${score.notes ? `<div class="sc-notes">${esc(score.notes)}</div>` : ''}
    </div>
  </div>`
}

function renderTesterHead() {
  const p = S.project
  if (!p) return
  const v2 = S.v2
  const open = v2?.trial?.status === 'open' ? v2.trial : null
  const trial = S.viewRound != null ? trialSummaryOf(S.viewRound) || (v2?.trial?.n === S.viewRound ? v2.trial : null) : v2?.trial || null
  const pill = $('#round-pill')
  if (!trial) {
    pill.textContent = '还没有实验田 ▾'
  } else {
    pill.textContent = `实验田 ${trial.n} · ${trial.status === 'open' ? '进行中' : '已结束'} ▾`
  }

  const bits = []
  if (trial && open && trial.n !== open.n) {
    bits.push(`正在看实验田 ${trial.n}（只读）<button class="link-btn" type="button" data-action="view-current-round">回到当前实验田</button>`)
  } else {
    if (open && p.currentVersion > open.version) bits.push(`新版 ${vlab(p.currentVersion)} 已就绪 · 刷新试验田后生效`)
    const loopState = v2?.loop?.state
    const loopLabel = { running: '自动循环进行中', waiting_human: '待你判人工检查点', paused: '自动循环已暂停', stopped: '自动循环已停止', done: '自动循环已完成' }[loopState]
    if (loopLabel) bits.push(loopLabel)
    if (loopState === 'waiting_human') {
      const pendingCards = (v2?.scores || []).filter((s) => (s.pendingHuman || []).length > 0).length
      if (pendingCards > 0) bits.push(`还有 ${pendingCards} 张分数卡待判，全部打完才会继续`)
    }
  }
  const notice = $('#tester-notice')
  notice.hidden = bits.length === 0
  notice.innerHTML = bits.join(' · ')

  $('#btn-reopen').hidden = true
  const tstop = $('#tester-stop')
  if (tstop) tstop.hidden = !(open && S.viewRound === open.n)
  $('#tester-round-note').textContent = trial
    ? `实验田 ${trial.n} · ${trial.status === 'open' ? '进行中' : '已结束'}`
    : '还没有实验田'
}

function renderTesterStream() {
  const el = $('#tester-stream')
  const blocks = S.roundBlocks
  const p = S.project
  const v2 = S.v2
  const viewingLatest = v2?.trial && S.viewRound === v2.trial.n
  // Show every score of the trial (a case can be tested several times), not
  // only the latest one per case.
  const scores = viewingLatest ? (v2.scores || []) : (S.viewScores || [])

  // Place each score card after the block it anchors to (the judge's last
  // assistant output). `anchorSeq` is exact for new scores; old scores only
  // have toSeq/lastSeq (may sit a few events later, e.g. turn/end), so resolve
  // to the last block with seq <= anchor.
  const cardsAt = new Map()
  for (const s of scores) {
    const anchor = Number.isFinite(s.anchorSeq) ? s.anchorSeq
      : Number.isFinite(s.toSeq) ? s.toSeq
        : Number.isFinite(s.lastSeq) ? s.lastSeq : null
    let idx = blocks.length - 1
    if (anchor !== null && blocks.length > 0) {
      idx = -1
      for (let i = 0; i < blocks.length; i += 1) {
        if (Number.isFinite(blocks[i].seq) && blocks[i].seq <= anchor) idx = i
      }
      if (idx < 0) idx = 0
    }
    if (idx < 0) idx = 0
    if (!cardsAt.has(idx)) cardsAt.set(idx, [])
    cardsAt.get(idx).push(s)
  }
  for (const list of cardsAt.values()) {
    list.sort((a, b) => (Number(a.attempt) || 0) - (Number(b.attempt) || 0)
      || String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
  }

  let html = ''
  if (blocks.length > 0) {
    for (let i = 0; i < blocks.length; i += 1) {
      html += blockHtml(blocks[i], i >= S.roundSeen, { who: 'tester', idx: i })
      for (const s of cardsAt.get(i) || []) html += scoreCardHtml(s)
    }
  } else if (S.roundText) {
    html = `<pre class="transcript-text">${esc(S.roundText)}</pre>`
  } else if (!p || (p.currentVersion || 0) < 1) {
    html = '<div class="chat-empty">等第一版出来，这里开第一片实验田。</div>'
  } else if (S.viewRound == null) {
    html = '<div class="chat-empty">还没有实验田。点右下角「开启新实验田」。</div>'
  } else {
    html = '<div class="chat-empty">这片实验田还没有对话。创造者会把测试词发进来。</div>'
  }
  if (blocks.length === 0) {
    for (const list of cardsAt.values()) for (const s of list) html += scoreCardHtml(s)
  }
  S.roundSeen = blocks.length
  setStream(el, html)
}

function renderTesterControls() {
  const p = S.project
  if (!p) return
  const open = S.v2?.trial?.status === 'open' ? S.v2.trial : null
  const btn = $('#tester-accept')
  const busy = S.busy.trial || S.busy.accept

  btn.disabled = false
  btn.title = '用创造者当前版本开一片新的实验田'
  if (busy) {
    btn.disabled = true
    btn.innerHTML = `<span class="spin" aria-hidden="true"></span>开启中…`
  } else if ((p.currentVersion || 0) < 1) {
    btn.disabled = true
    btn.textContent = '等第一版出来'
  } else {
    btn.textContent = '开启新实验田'
  }

  const input = $('#tester-input')
  const canChat = Boolean(open && S.viewRound === open.n)
  input.disabled = !canChat
  input.placeholder = canChat
    ? '向试验田发送消息…'
    : open
      ? '正在看旧实验田，回到当前实验田再发消息'
      : (p.currentVersion || 0) < 1
        ? '等创造者写出第一版'
        : '还没有进行中的实验田，点「开启新实验田」'
}

/* ── actions: creator & tester ─────────────────────────── */

function updateCreatorBusy() {
  const btn = $('#creator-send')
  const input = $('#creator-input')
  btn.disabled = false
  input.disabled = false
  btn.title = S.busy.creator ? '插话（Enter）' : '发送（Enter）'
  btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4z"/></svg>'
  const stop = $('#creator-stop')
  if (stop) stop.hidden = !S.busy.creator
}

async function sendCreator() {
  if (!S.project) return
  const input = $('#creator-input')
  const text = (input.value || '').trim()
  if (!text) return

  // 正在跑：Enter = 中途插话（steer），不打断当前回合。
  if (S.busy.creator) {
    S.drafts.creator = ''
    input.value = ''
    autoGrow(input)
    S.creatorBlocks = [...S.creatorBlocks, { kind: 'user', text, seq: `local-${Date.now()}` }]
    renderCreatorStream()
    scrollStreamBottom('creator-stream')
    try {
      await api('creator/steer', { id: S.project.id, text })
      toast('已插话')
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true)
    }
    return
  }

  S.busy.creator = true
  S.creatorStartedAt = Date.now()
  S.creatorError = null
  S.drafts.creator = ''
  input.value = ''
  autoGrow(input)
  updateCreatorBusy()
  S.creatorBlocks = [...S.creatorBlocks, { kind: 'user', text, seq: `local-${Date.now()}` }]
  renderCreatorStream()
  scrollStreamBottom('creator-stream')
  try {
    await api('creator/message', { id: S.project.id, text })
    S.creatorError = null
    await refreshProject()
  } catch (err) {
    S.creatorError = err instanceof Error ? err.message : String(err)
    toast(S.creatorError, true)
  } finally {
    S.busy.creator = false
    S.creatorStartedAt = null
    updateCreatorBusy()
    renderCreatorStream()
    renderTesterControls()
    renderTopbar()
  }
}

async function stopCreator() {
  if (!S.project) return
  try {
    const v = await api('creator/stop', { id: S.project.id })
    toast(v.accepted ? '已请求停止' : '没有正在跑的回合')
  } catch (err) {
    toast(err.message, true)
  }
}

async function stopTester() {
  if (!S.project) return
  try {
    const v = await api('tester/stop', { id: S.project.id })
    toast(v.accepted ? '已请求停止' : '没有正在跑的回合')
  } catch (err) {
    toast(err.message, true)
  }
}

async function sendTester() {
  if (!S.project) return
  const input = $('#tester-input')
  const text = (input.value || '').trim()
  if (!text) return
  const open = S.v2?.trial?.status === 'open' ? S.v2.trial : null
  if (!open) return
  S.drafts.tester = ''
  input.value = ''
  autoGrow(input)
  try {
    await api('tester/send', { id: S.project.id, text })
    S.roundBlocks = [...S.roundBlocks, { kind: 'user', text, seq: `local-${Date.now()}` }]
    S.roundSeen = S.roundBlocks.length
    renderTesterStream()
    scrollStreamBottom('tester-stream')
  } catch (err) {
    toast(err.message, true)
  }
}

/** 把创造者给的「实验输入」直接发到试验田，省掉复制粘贴。 */
async function sendSnippetToTester(key) {
  if (!S.project) return
  const text = S.snippets.get(key)
  if (!text) return
  const open = S.v2?.trial?.status === 'open' ? S.v2.trial : null
  if (!open) {
    toast('还没有进行中的实验田，点「开启新实验田」', true)
    return
  }
  try {
    if (S.viewRound !== open.n) await selectRound(open.n)
    await api('tester/send', { id: S.project.id, text })
    S.roundBlocks = [...S.roundBlocks, { kind: 'user', text, seq: `local-${Date.now()}` }]
    S.roundSeen = S.roundBlocks.length
    renderTesterStream()
    toast('已发到试验田')
  } catch (err) {
    toast(err.message, true)
  }
}

/** Submit answers for an inline ask_user_question card. */
async function submitAnswers(el) {
  if (!S.project) return
  const card = el.closest('.q-card')
  if (!card || card.classList.contains('is-answered')) return
  const callId = card.getAttribute('data-call-id') || ''
  const scope = card.getAttribute('data-scope') || 'creator'
  if (!callId) {
    toast('这个提问没有 callId，答不了', true)
    return
  }
  const blocks = Array.from(card.querySelectorAll('.q-block'))
  const answers = []
  for (const block of blocks) {
    const id = block.getAttribute('data-qid') || ''
    const input = block.querySelector('.q-input')
    const value = (input?.value || '').trim()
    if (!value) {
      toast('先把每个问题都答一下', true)
      if (input) input.focus()
      return
    }
    let labels = []
    try {
      labels = JSON.parse(block.getAttribute('data-labels') || '[]')
    } catch {
      labels = []
    }
    const item = { id, selected: [] }
    if (Array.isArray(labels) && labels.includes(value)) item.selected = [value]
    else item.custom = value
    answers.push(item)
  }
  try {
    const route = scope === 'round' ? 'round/answer' : 'creator/answer'
    const v = await api(route, { id: S.project.id, callId, answers })
    if (v.accepted === false) {
      toast('这个提问已经失效了', true)
      return
    }
    card.classList.add('is-answered')
    el.disabled = true
    el.textContent = '已提交'
    toast('答案已提交')
  } catch (err) {
    toast(err.message, true)
  }
}

async function onAcceptClick() {
  if (!S.project || S.busy.trial || S.busy.accept || S.busy.round) return
  await openNewTrial()
}

/** 人工检查点打分（过 / 不过 + 理由）；不过时理由必填。 */
async function submitHumanScore(el) {
  if (!S.project) return
  const scoreId = el.getAttribute('data-score-id') || ''
  const hid = el.getAttribute('data-hid') || ''
  const result = el.getAttribute('data-result') === 'pass' ? 'pass' : 'fail'
  const row = el.closest('.sc-human-row')
  const noteEl = row ? row.querySelector('.sc-reason-input') : null
  const note = noteEl ? noteEl.value.trim() : ''
  if (result === 'fail' && note === '') {
    toast('判「不过」请写一句理由', true)
    if (noteEl) noteEl.focus()
    return
  }
  try {
    await api('score/human', { id: S.project.id, scoreId, items: [{ id: hid, result, note }] })
    if (noteEl) {
      const key = noteEl.getAttribute('data-note-key') || ''
      if (key) delete S.scoreDrafts[key]
    }
    await refreshProject()
    const pendingCards = (S.v2?.scores || []).filter((s) => (s.pendingHuman || []).length > 0).length
    const base = result === 'pass' ? `已判「过」：${hid}` : `已判「不过」：${hid}`
    toast(pendingCards > 0 ? `${base} · 还差 ${pendingCards} 张分数卡待判` : base)
  } catch (err) {
    toast(err.message, true)
  }
}

async function openNewTrial() {
  await doOpenNewTrial(false)
}

async function doOpenNewTrial(force) {
  if (!S.project) return
  S.busy.trial = true
  renderTopbar()
  renderTesterControls()
  try {
    const v = await api('trial/open', { id: S.project.id, ...(force ? { force: true } : {}) })
    await refreshProject()
    const n = v?.trial?.n
    if (n) toast(force ? `已跳过待判分数卡，开启实验田 ${n}` : `已开启实验田 ${n}`)
  } catch (err) {
    if (!force && err.code === 'human-pending') {
      confirmModal(
        '跳过未判分数卡，直接重测？',
        `${err.message}\n\n旧实验田和待判分数卡会保留（仍可回看），只是这一轮不等它们了；新实验田开好后创造者会继续跑测试。`,
        '跳过并开新实验田',
        () => doOpenNewTrial(true),
      )
      return
    }
    toast(err.message, true)
  } finally {
    S.busy.trial = false
    renderTopbar()
    renderTesterControls()
  }
}

function reopenRound() {
  if (!S.project) return
  confirmModal('重开本轮', '这一轮会作废（旧会话留一份只读档），同版本开一轮新的。', '重开本轮', async () => {
    await api('round/reopen', { id: S.project.id })
    await refreshProject()
    toast('已重开本轮')
  })
}

async function pollTrial() {
  if (!S.project) return
  if (document.hidden) return
  const ov = await api('overview/get', { id: S.project.id }).catch(() => null)
  let ovChanged = false
  if (ov) {
    ovChanged = JSON.stringify(ov) !== JSON.stringify(S.v2)
    S.v2 = ov
    let follow = false
    if (ov.trial && S.viewRound == null) follow = true
    if (follow || (S.viewRound != null && ov.trial && ov.trial.n > S.viewRound && ov.trial.status === 'open')) {
      S.viewRound = ov.trial.n
      S.roundSeen = 0
    }
    if (ovChanged) {
      S.versionLabels = ov.labels || S.versionLabels
      renderTopbar()
      renderCreatorHead()
      renderTesterHead()
      renderTesterControls()
    }
  }
  if (S.viewRound == null) {
    if (ovChanged) renderTesterStream()
    return
  }
  const b = await api('trial/blocks', { id: S.project.id, trial: S.viewRound }).catch(() => null)
  const nextBlocks = b?.blocks || []
  const nextText = b?.text || ''
  const changed = JSON.stringify(nextBlocks) !== JSON.stringify(S.roundBlocks) || nextText !== S.roundText
  if (changed) {
    S.roundBlocks = nextBlocks
    S.roundText = nextText
    renderTesterStream()
  } else if (ovChanged) {
    renderTesterStream()
  }
}

async function pollCreator() {
  if (!S.project) return
  if (document.hidden) return
  const c = await api('creator/transcript', { id: S.project.id }).catch(() => null)
  if (!c) return
  const blocks = c.blocks || []
  if (JSON.stringify(blocks) !== JSON.stringify(S.creatorBlocks)) {
    S.creatorBlocks = blocks
    renderCreatorStream()
  }
}

async function selectRound(n) {
  if (!S.project) return
  S.viewRound = n
  S.roundSeen = 0
  S.viewScores = null
  if (S.v2?.trial?.n !== n) {
    const list = await api('score/list', { id: S.project.id, trial: n }).catch(() => null)
    if (list) S.viewScores = list.scores || []
  }
  await refreshTranscripts()
  renderTesterHead()
  renderTesterStream()
  renderTesterControls()
  closeModal()
}

async function openRoundPicker() {
  if (!S.project) return
  const trials = [...(S.v2?.trials || [])].sort((a, b) => b.n - a.n)
  const rows = trials.length
    ? trials
        .map((t) => {
          const st = t.status === 'open' ? '进行中' : '已结束'
          const current = t.n === S.viewRound ? '（正在看）' : ''
          return `<div class="round-row">
            <b>实验田 ${t.n}</b>
            <div class="v-note">${st} · ${t.caseCount || 0} 个 case${current}</div>
            <button class="link-btn" type="button" data-action="view-round" data-round="${t.n}">查看</button>
          </div>`
        })
        .join('')
    : '<div class="chat-empty">还没有实验田。</div>'
  openModal(modalShell('实验田', '每片实验田 = 一次试验会话（多轮对话）；点「查看」翻旧实验田（只读）。', `<div>${rows}</div>`, '<button class="tbtn" type="button" data-action="modal-close">关闭</button>'))
}

function openVersions() {
  if (!S.project) return
  const versions = [...(S.project.versions || [])].sort((a, b) => b.n - a.n)
  const rows = versions.length
    ? versions
        .map((v) => {
          const cur = v.n === S.project.currentVersion ? ' · 当前' : ''
          return `<div class="version-row">
            <b>${vlab(v.n)}${cur}</b>
            <div class="v-note">${esc(v.changeNote || '（没有说明）')}</div>
            <span class="v-time">${esc(fmtTime(v.createdAt))}</span>
            <button class="link-btn" type="button" data-action="from-version" data-version="${v.n}">拿这版重开试验</button>
          </div>`
        })
        .join('')
    : '<div class="chat-empty">还没有版本。</div>'
  openModal(modalShell('版本档案', '每改一版存一版；拿某版重开试验会把它写回目录并记成新版本。', `<div>${rows}</div>`, '<button class="tbtn" type="button" data-action="modal-close">关闭</button>'))
}

function confirmFromVersion(n) {
  confirmModal('拿这版重开试验田', `会把 ${vlab(n)} 的文件写回技能目录（记成新版本），并开一片新实验田；进行中的实验田会关闭。`, '重开', async () => {
    await api('trial/from-version', { id: S.project.id, version: n })
    await refreshProject()
    toast(`已回退到 ${vlab(n)} 重开实验田`)
  })
}

function scrollToReport() {
  const cards = Array.from(document.querySelectorAll('.score-card'))
  const card = cards.length > 0 ? cards[cards.length - 1] : document.getElementById('report-card')
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

/* ── history / inventory / projects ────────────────────── */

async function openHistory() {
  showScrim(true)
  $('#history-drawer').hidden = false
  await loadInventory()
  renderHistoryLists()
  $('#history-search').focus()
}

async function loadInventory() {
  try {
    const v = await api('inventory/list')
    S.inventory = v.skills || []
  } catch {
    S.inventory = []
  }
}

function renderHistoryLists() {
  const q = (S.historyQuery || '').toLowerCase()

  const projects = S.projects.filter((p) => {
    if (!q) return true
    return p.displayName.toLowerCase().includes(q) || p.skillName.toLowerCase().includes(q)
  })
  $('#project-list').innerHTML = projects.length
    ? projects
        .map((p) => {
          const score = p.aligned ? `${p.passed}/${p.total}` : '—'
          const cls = p.aligned && p.total > 0 && p.passed === p.total ? 'ok' : ''
          const del = p.status !== 'published' ? `<button class="row-del" type="button" data-action="delete-project" data-id="${esc(p.id)}" title="删除草稿" aria-label="删除草稿">✕</button>` : ''
          return `<div class="list-row${p.id === S.currentId ? ' is-current' : ''}" data-action="open-project" data-id="${esc(p.id)}" role="button" tabindex="0">
            <div class="list-main">
              <div class="list-title">${esc(p.displayName)}</div>
              <div class="list-sub">${p.currentLabel || `v${p.currentVersion}`} · ${p.status === 'published' ? '已发布' : '草稿中'} · ${p.rounds} 轮</div>
            </div>
            <span class="list-side ${cls}">${score}</span>
            ${del}
          </div>`
        })
        .join('')
    : '<div class="chat-empty">还没有造过的 skill。</div>'

  const skills = S.inventory.filter((s) => {
    if (!q) return true
    return String(s.name || '').toLowerCase().includes(q) || String(s.description || '').toLowerCase().includes(q)
  })
  $('#inventory-list').innerHTML = skills.length
    ? skills
        .map((s) => {
          const hasProject = S.projects.some((p) => p.skillName === s.name)
          return `<div class="list-row" data-action="import-skill" data-name="${esc(s.name)}" role="button" tabindex="0">
            <div class="list-main">
              <div class="list-title">${esc(s.name)}</div>
              <div class="list-sub">${esc(s.description || '（没有描述）')}</div>
            </div>
            <span class="list-side">${hasProject ? '在造' : s.writable ? '可写' : '只读'}</span>
          </div>`
        })
        .join('')
    : '<div class="chat-empty">没有匹配的 skill。</div>'
}

/** 回到主界面：取消当前项目选择，显示「新造一个 / 从本机选一个」。 */
async function goHome() {
  closeAllDrawers()
  closeModal()
  await api('project/current', { id: null }).catch(() => {})
  clearProject()
  renderTopbar()
  const st = await api('state').catch(() => null)
  if (st) {
    S.projects = st.projects || []
    S.settings = st.settings || {}
  }
  renderHistoryLists()
}

async function switchProject(id) {
  if (!id) return
  closeAllDrawers()
  try {
    await loadProject(id)
  } catch (err) {
    toast(err.message, true)
  }
}

function deleteProjectFlow(id) {
  const p = S.projects.find((x) => x.id === id)
  if (!p) return
  confirmModal('删除草稿', `确定删除草稿「${p.displayName}」吗？草稿只在项目隔离区里，删除后会移进回收站；本机技能库不会被动到。之后可以重新建同名。`, '删除', async () => {
    await api('project/delete', { id })
    const st = await api('state')
    S.projects = st.projects || []
    S.settings = st.settings || {}
    if (S.currentId === id) {
      clearProject()
    }
    renderTopbar()
    renderHistoryLists()
    toast('已删除草稿')
  })
}

async function importSkill(name) {
  if (!name) return
  const existing = S.projects.find((p) => p.skillName === name)
  if (existing) {
    await switchProject(existing.id)
    return
  }
  const item = S.inventory.find((s) => s.name === name)
  const desc = item && item.writable === false
    ? `「${name}」是只读的（内置/插件自带），会复制成一份可写的草稿来体检，原版不动。`
    : `把「${name}」复制一份进隔离草稿区体检：先读它、拟标准，再开第 1 轮。原版留在技能库不动。`
  confirmModal('拉进来体检？', desc, '拉进来', async () => {
    const v = await api('project/import', { skillName: name })
    closeAllDrawers()
    await loadProject(v.project.id)
    toast(v.copiedFrom ? `已复制为 ${v.project.skillName} 并拉进来` : '已拉进来')
  })
}

function openVariant() {
  if (!S.project) return
  const original = S.project.origin?.originalName || S.project.skillName
  const def = `${original}-variant`
  openModal(modalShell(
    '做个变种',
    `原版「${original}」留在技能库不动；变种用新名字在隔离草稿区里继续做。发布时再选「取代原版」或「与原版共存」。`,
    `<div class="field"><label for="var-name">变种的新名字（目录名，kebab-case）</label><input id="var-name" value="${esc(def)}" autocomplete="off"></div>`,
    '<button class="tbtn" type="button" data-action="modal-close">取消</button><button class="tbtn primary" type="button" data-action="variant-submit">建立变种</button>',
  ))
  const input = $('#var-name')
  if (input) input.focus()
}

async function submitVariant() {
  const newName = ($('#var-name')?.value || '').trim()
  if (!newName) {
    toast('变种要用新名字', true)
    return
  }
  const v = await api('project/variant', { id: S.project.id, newName })
  closeModal()
  await refreshProject()
  toast(`变种已建立：${v.project.skillName}`)
}

function restoreOriginal() {
  confirmModal('还原原版', '把体检前那份底（v1）写回技能目录，记为当前版本。', '还原', async () => {
    await api('project/restore-original', { id: S.project.id })
    await refreshProject()
    S.originalChanged = false
    renderCreatorNotice()
    toast('已还原原版')
  })
}

/* ── files drawer ──────────────────────────────────────── */

async function openFiles() {
  if (!S.project) return
  showScrim(true)
  $('#files-drawer').hidden = false
  await loadFileTree()
  const has = (p) => S.files.tree.some((f) => f.path === p)
  const dirty = Boolean(S.files.path) && S.files.content !== S.files.saved
  if (S.files.path && has(S.files.path)) {
    // Re-read from disk on every open: the creator may have rewritten the file
    // since the drawer was last shown. Never clobber unsaved edits.
    if (!dirty) await openFile(S.files.path).catch(() => {})
  } else {
    const first = S.files.tree.find((f) => f.path === 'SKILL.md') || S.files.tree[0]
    if (first) await openFile(first.path).catch(() => {})
    else {
      S.files.path = null
      S.files.content = ''
      S.files.saved = ''
    }
  }
  renderFiles()
}

/** Keep an open, non-dirty file in sync when the creator rewrites it. */
async function pollOpenFile() {
  if (!S.project) return
  const drawer = $('#files-drawer')
  if (!drawer || drawer.hidden || !S.files.path) return
  if (S.files.content !== S.files.saved) return
  const v = await api('file/read', { id: S.project.id, path: S.files.path }).catch(() => null)
  if (!v || typeof v.content !== 'string') return
  if (v.content !== S.files.content) {
    S.files.content = v.content
    S.files.saved = v.content
    renderFiles()
  }
}

async function loadFileTree() {
  try {
    const v = await api('file/tree', { id: S.project.id })
    S.files.tree = v.files || []
  } catch {
    S.files.tree = []
  }
}

async function openFile(path) {
  if (!S.project || !path) return
  const v = await api('file/read', { id: S.project.id, path })
  S.files.path = path
  S.files.content = v.content ?? ''
  S.files.saved = S.files.content
  renderFiles()
}

function renderFileDirty() {
  const dirty = S.files.path && S.files.content !== S.files.saved
  $('#file-dirty').textContent = dirty ? '有未保存的改动' : S.files.path ? '已保存' : ''
}

function renderFiles() {
  const tree = $('#file-tree')
  tree.innerHTML = S.files.tree.length
    ? S.files.tree
        .map((f) => `<button class="file-item${f.path === S.files.path ? ' is-active' : ''}" type="button" data-action="file-open" data-path="${esc(f.path)}">${esc(f.path)}</button>`)
        .join('')
    : '<div class="chat-empty">还没有文件</div>'
  $('#file-path').textContent = S.files.path || '选择文件'
  const ta = $('#file-content')
  ta.value = S.files.content
  ta.disabled = !S.files.path
  renderFileDirty()
  $('#file-save').disabled = !S.files.path || S.busy.file
  $('#file-delete').disabled = !S.files.path
}

async function saveFile() {
  if (!S.project || !S.files.path) return
  S.files.content = $('#file-content').value
  S.busy.file = true
  renderFiles()
  try {
    const v = await api('file/save', { id: S.project.id, path: S.files.path, content: S.files.content })
    S.files.saved = S.files.content
    await refreshProject({ keepView: true })
    await loadFileTree()
    renderFiles()
    toast(v.version ? `已保存，记为 ${vlab(v.version.n)}` : '没有变化')
  } catch (err) {
    toast(err.message, true)
  } finally {
    S.busy.file = false
    renderFiles()
  }
}

function deleteFile() {
  if (!S.project || !S.files.path) return
  const path = S.files.path
  confirmModal('删除文件', `确定删除 ${path} 吗？会记成一个新版本。`, '删除', async () => {
    await api('file/delete', { id: S.project.id, path })
    S.files.path = null
    S.files.content = ''
    S.files.saved = ''
    await refreshProject({ keepView: true })
    await loadFileTree()
    renderFiles()
    toast('已删除')
  })
}

function openNewFile() {
  if (!S.project) return
  openModal(modalShell(
    '新建文件',
    '输入相对 skill 目录的路径，例如 references/notes.md。保存后会记成一个新版本。',
    '<div class="field"><label for="nf-path">文件路径</label><input id="nf-path" placeholder="references/notes.md" autocomplete="off"></div>',
    '<button class="tbtn" type="button" data-action="modal-close">取消</button><button class="tbtn primary" type="button" data-action="newfile-submit">建立并编辑</button>',
  ))
  const input = $('#nf-path')
  if (input) input.focus()
}

async function submitNewFile() {
  const path = ($('#nf-path')?.value || '').trim()
  if (!path) {
    toast('先写个文件路径', true)
    return
  }
  S.files.path = path
  S.files.content = ''
  S.files.saved = ''
  closeModal()
  renderFiles()
  $('#file-content').focus()
}

/* ── publish ───────────────────────────────────────────── */

async function openPublish() {
  if (!S.project) return
  try {
    const preview = await api('publish/preview', { id: S.project.id })
    S.publish = {
      preview,
      mode: preview.variant ? 'replace' : null,
      skillName: preview.fields?.skillName || S.project.skillName,
      description: preview.fields?.description ?? S.project.description,
      syncGithub: preview.github?.default === true,
      error: null,
    }
    renderPublishModal()
  } catch (err) {
    toast(err.message, true)
  }
}

function renderPublishModal() {
  const pub = S.publish
  if (!pub) return
  const preview = pub.preview
  const gate = preview.gate || {}
  const variant = preview.variant
  const warn = gate.ok ? '' : (gate.message || '最近一轮未全过，或还没试过')
  const modes = variant
    ? `<div class="field"><label>变种怎么处理原版</label>
        <div class="choice-row">
          <button class="choice${pub.mode === 'replace' ? ' is-on' : ''}" type="button" data-action="publish-mode" data-mode="replace">
            <b>取代原版</b><span>变种接管原版名字；原版留在存放区（可还原）</span>
          </button>
          <button class="choice${pub.mode === 'coexist' ? ' is-on' : ''}" type="button" data-action="publish-mode" data-mode="coexist">
            <b>与原版共存</b><span>原版保留在技能库；变种用自己的新名字安装</span>
          </button>
        </div>
      </div>`
    : ''
  const gh = preview.github || { configured: false, enabled: false, default: false }
  const ghChecked = Boolean(pub.syncGithub)
  const ghHint = gh.configured
    ? (ghChecked
        ? '已配置 GitHub 仓库：点「确认发布」时会同时上传到 GitHub。'
        : '不勾选就只发布到本机技能库，不会上传 GitHub。')
    : (ghChecked
        ? `还没配置 GitHub 仓库：这次仍只会发布到本机技能库，不会上传。请先 <button class="link-btn" type="button" data-action="open-settings">去设置</button> 填 GitHub 仓库目录，再发布。`
        : '还没配置 GitHub 仓库；不勾选就只发布到本机技能库。要同步 GitHub 请先 <button class="link-btn" type="button" data-action="open-settings">去设置</button> 填仓库目录。')
  const nameInvalid = Boolean(pub.error)
  const body = `${modes}
    <div class="field"><label for="pub-name">名字（目录名：英文小写字母、数字、连字符）</label><input id="pub-name" class="${nameInvalid ? 'is-invalid' : ''}" value="${esc(pub.skillName)}" autocomplete="off" aria-invalid="${nameInvalid ? 'true' : 'false'}"${variant && pub.mode === 'replace' ? ' disabled' : ''}>${nameInvalid ? `<div class="field-error" role="alert">${esc(pub.error)}</div>` : ''}<div class="field-hint">目录名只能用英文小写字母、数字和连字符（-），例如 nsfw-costume-design；中文显示名不受影响（当前：${esc(S.project.displayName)}）。</div></div>
    <div class="field"><label for="pub-desc">一句话描述（日常会话里判断要不要想起它）</label><textarea id="pub-desc" rows="3">${esc(pub.description || '')}</textarea></div>
    <div class="field"><label class="pub-check"><input id="pub-github" type="checkbox"${ghChecked ? ' checked' : ''}><span>同时发布到 GitHub</span></label><div class="field-hint">${ghHint}</div></div>
    ${warn ? `<div class="modal-warn">${esc(warn)}</div>` : ''}
    <p class="modal-sub">名字和一句话描述已从 SKILL.md 自动带入，直接「确认发布」即可（想改也可以改）。发布前草稿只待在项目隔离区；发布后才会复制进本机技能库。</p>
    <div class="modal-actions">
      <button class="tbtn" type="button" data-action="modal-close">再改改</button>
      <button class="tbtn primary" type="button" data-action="publish-confirm"${S.busy.publish ? ' disabled' : ''}>${S.busy.publish ? '发布中…' : '确认发布'}</button>
    </div>`
  const html = `<div class="modal-overlay">
    <div class="modal-scrim" data-action="modal-close"></div>
    <div class="modal-card" role="dialog" aria-modal="true" aria-label="发布">
      <h2>发布 · ${esc(S.project.displayName)}</h2>
      <p class="modal-sub">当前版本 ${vlab(preview.version)}${pub.mode === 'replace' ? ` · 将用原版名字 ${esc(preview.variant.originalName)}` : ''}</p>
      ${body}
    </div>
  </div>`
  $('#modal-root').innerHTML = html
}

async function submitPublish() {
  const pub = S.publish
  if (!pub || S.busy.publish) return
  const name = ($('#pub-name')?.value || '').trim()
  const description = ($('#pub-desc')?.value || '').trim()
  const ghEl = $('#pub-github')
  S.publish.skillName = name
  S.publish.description = description
  S.publish.syncGithub = ghEl ? ghEl.checked : false
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    S.publish.error = name === ''
      ? '名字不能为空。'
      : '目录名只能用英文小写字母、数字和连字符（-），不能有中文、空格或大写。例如：nsfw-costume-design（中文显示名不受影响）。'
    renderPublishModal()
    const input = $('#pub-name')
    if (input) input.focus()
    return
  }
  S.publish.error = null
  S.busy.publish = true
  renderPublishModal()
  try {
    const body = {
      id: S.project.id,
      skillName: name,
      description,
      syncGithub: S.publish.syncGithub === true,
    }
    if (pub.preview.variant) body.mode = pub.mode || 'replace'
    const v = await api('publish', body)
    S.busy.publish = false
    S.publish = null
    closeModal()
    await refreshProject()
    const sync = v.sync || {}
    if (sync.status === 'failed') toast(`已发布；GitHub 推送失败：${sync.detail || sync.message || '看设置'}`, true)
    else if (sync.status === 'synced') toast('已发布，并同步到 GitHub')
    else if (sync.status === 'skipped') toast('已发布到本机技能库（未同步 GitHub）')
    else if (sync.status === 'unconfigured') toast('已发布（还没配置 GitHub 仓库，未同步）')
    else toast('已发布')
  } catch (err) {
    S.busy.publish = false
    S.publish.error = err instanceof Error ? err.message : String(err)
    renderPublishModal()
  }
}

/* ── new project / settings ────────────────────────────── */

function openNewProject() {
  openModal(modalShell(
    '新造一个 skill',
    '给它起个名字；skill 名是目录名（小写字母、数字、连字符）。留空会自动生成。',
    `<div class="field"><label for="np-name">显示名</label><input id="np-name" placeholder="例如：旅行规划师" autocomplete="off"></div>
     <div class="field"><label for="np-skill">skill 名（目录名，可留空）</label><input id="np-skill" placeholder="travel-planner" autocomplete="off"></div>
     <div class="field"><label for="np-desc">一句话描述（给自己看）</label><input id="np-desc" placeholder="把旅行需求变成可执行行程" autocomplete="off"></div>`,
    '<button class="tbtn" type="button" data-action="modal-close">取消</button><button class="tbtn primary" type="button" data-action="new-project-submit">建立工位</button>',
  ))
  const input = $('#np-name')
  if (input) input.focus()
}

async function submitNewProject() {
  const displayName = ($('#np-name')?.value || '').trim()
  const skillName = ($('#np-skill')?.value || '').trim()
  const description = ($('#np-desc')?.value || '').trim()
  const body = {}
  if (displayName) body.displayName = displayName
  if (skillName) body.skillName = skillName
  if (description) body.description = description
  const v = await api('project/create', body)
  closeModal()
  await loadProject(v.project.id)
  toast('工位建好了，对创造者说说你想做什么')
}

function catalogHas(provider, model) {
  const list = S.modelCatalog?.providers || []
  return list.some((p) => p.id === provider && (p.models || []).some((m) => m.id === model))
}

function roleSelectOptions(current, defaultModel) {
  const cur = current && current.provider && current.model ? current : null
  const groups = (S.modelCatalog?.providers || [])
    .map((p) => {
      const opts = (p.models || [])
        .map((m) => {
          const isSel = cur && cur.provider === p.id && cur.model === m.id
          return `<option value="${esc(JSON.stringify({ provider: p.id, model: m.id }))}"${isSel ? ' selected' : ''}>${esc(m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id)}</option>`
        })
        .join('')
      return opts ? `<optgroup label="${esc(p.name || p.id)}">${opts}</optgroup>` : ''
    })
    .join('')
  const defLabel = defaultModel ? `跟随全局默认（${defaultModel.provider} / ${defaultModel.model}）` : '跟随全局默认'
  const custom = cur && !catalogHas(cur.provider, cur.model)
  return `<option value=""${!cur ? ' selected' : ''}>${esc(defLabel)}</option>${groups}<option value="__custom__"${custom ? ' selected' : ''}>自定义（手填 provider / model）</option>`
}

function renderSettingsModal() {
  const s = S.settings || {}
  const role = (key) => s.roles?.[key] || {}
  const memoryRow = (e, scope) => `<li class="mem-item"><span class="mem-text">${esc(e.text)}</span><button class="link-btn" type="button" data-action="memory-delete" data-scope="${scope}" data-entry-id="${esc(e.id)}">删除</button></li>`
  const memoryPanel = () => {
    const g = S.memory?.global || []
    const p = S.memory?.project || []
    return `<div class="mem-group"><div class="mem-head">全局记忆 · 关于你怎么做事</div>${
      g.length ? `<ul class="mem-list">${g.map((e) => memoryRow(e, 'global')).join('')}</ul>` : '<div class="mem-empty">还没有全局记忆。</div>'
    }<div class="mem-add"><input id="st-memory-text" placeholder="加一条全局记忆（≤80 字）" autocomplete="off"><button class="tbtn small" type="button" data-action="memory-add" data-scope="global">添加</button></div></div>
    <div class="mem-group"><div class="mem-head">项目记忆 · 这个 skill 专属${S.project ? '' : '（先选一个项目）'}</div>${
      p.length ? `<ul class="mem-list">${p.map((e) => memoryRow(e, 'project')).join('')}</ul>` : '<div class="mem-empty">还没有项目记忆。</div>'
    }${S.project ? '<div class="mem-add"><input id="st-memory-text-project" placeholder="加一条项目记忆（≤80 字）" autocomplete="off"><button class="tbtn small" type="button" data-action="memory-add" data-scope="project">添加</button></div>' : ''}</div>`
  }
  const memoryHtml = `<div class="settings-memory"><h3 class="mem-title">创造者记忆</h3><div id="st-memory-panel">${memoryPanel()}</div></div>`
  const dm = S.defaultModel
  const dmText = dm
    ? `${dm.provider} / ${dm.model}${dm.reasoningEffort ? ' · ' + dm.reasoningEffort : ''}`
    : '还没读到全局默认模型'
  const roleRow = (key, label) => {
    const cur = role(key)
    const custom = Boolean(cur.provider && cur.model && !catalogHas(cur.provider, cur.model))
    return `<div class="field">
      <label for="st-role-${key}-select">${label}</label>
      <select id="st-role-${key}-select">${roleSelectOptions(cur, dm)}</select>
      <div class="role-custom" id="st-role-${key}-custom"${custom ? '' : ' hidden'}>
        <input id="st-role-${key}-provider" placeholder="provider" value="${esc(cur.provider || '')}" autocomplete="off">
        <input id="st-role-${key}-model" placeholder="model" value="${esc(cur.model || '')}" autocomplete="off">
      </div>
    </div>`
  }
  const body = `<div class="modal-warn" style="background:var(--accent-soft);color:var(--ink)">当前全局默认模型：<b>${esc(dmText)}</b></div>
    ${roleRow('creator', '创造者')}
    ${roleRow('auditor', '审计员')}
    ${roleRow('tester', '试验田')}
    <div class="field"><label for="st-gh-repo">GitHub 仓库目录（本地 clone 路径）</label><input id="st-gh-repo" value="${esc(s.github?.repoDir || '')}" placeholder="例如 D:\\my-skills-repo" autocomplete="off"></div>
    <div class="field"><label><input id="st-gh-enabled" type="checkbox"${s.github?.enabled ? ' checked' : ''} style="width:auto;margin-right:6px">发布时默认同步到 GitHub（发布弹窗里可改）</label></div>
    ${memoryHtml}`
  openModal(modalShell('设置', '三个角色各自用哪个模型；从可用清单里选，留空跟随全局。下面还能管创造者的记忆。', body,
    '<button class="tbtn" type="button" data-action="modal-close">取消</button><button class="tbtn primary" type="button" data-action="settings-submit">保存</button>'))
}

async function refreshMemoryPanel() {
  const v = await api('memory/list', S.project ? { id: S.project.id } : {}).catch(() => null)
  if (v) S.memory = v.memory || { global: [], project: [] }
  const el = $('#st-memory-panel')
  if (el) {
    const g = S.memory?.global || []
    const p = S.memory?.project || []
    const memoryRow = (e, scope) => `<li class="mem-item"><span class="mem-text">${esc(e.text)}</span><button class="link-btn" type="button" data-action="memory-delete" data-scope="${scope}" data-entry-id="${esc(e.id)}">删除</button></li>`
    el.innerHTML = `<div class="mem-group"><div class="mem-head">全局记忆 · 关于你怎么做事</div>${
      g.length ? `<ul class="mem-list">${g.map((e) => memoryRow(e, 'global')).join('')}</ul>` : '<div class="mem-empty">还没有全局记忆。</div>'
    }<div class="mem-add"><input id="st-memory-text" placeholder="加一条全局记忆（≤80 字）" autocomplete="off"><button class="tbtn small" type="button" data-action="memory-add" data-scope="global">添加</button></div></div>
    <div class="mem-group"><div class="mem-head">项目记忆 · 这个 skill 专属${S.project ? '' : '（先选一个项目）'}</div>${
      p.length ? `<ul class="mem-list">${p.map((e) => memoryRow(e, 'project')).join('')}</ul>` : '<div class="mem-empty">还没有项目记忆。</div>'
    }${S.project ? '<div class="mem-add"><input id="st-memory-text-project" placeholder="加一条项目记忆（≤80 字）" autocomplete="off"><button class="tbtn small" type="button" data-action="memory-add" data-scope="project">添加</button></div>' : ''}</div>`
  }
}

async function openSettings() {
  try {
    const m = await api('models/list')
    S.modelCatalog = { providers: m.providers || [] }
    if (m.defaultModel) S.defaultModel = m.defaultModel
  } catch {
    S.modelCatalog = S.modelCatalog || { providers: [] }
  }
  try {
    const mem = await api('memory/list', S.project ? { id: S.project.id } : {})
    S.memory = mem.memory || { global: [], project: [] }
  } catch {
    S.memory = S.memory || { global: [], project: [] }
  }
  renderSettingsModal()
}

async function submitSettings() {
  const repoDir = ($('#st-gh-repo')?.value || '').trim()
  const enabled = Boolean($('#st-gh-enabled')?.checked)
  const roles = {}
  for (const key of ['creator', 'auditor', 'tester']) {
    const select = $(`#st-role-${key}-select`)
    const value = select ? select.value : ''
    if (value === '__custom__') {
      const provider = ($(`#st-role-${key}-provider`)?.value || '').trim()
      const model = ($(`#st-role-${key}-model`)?.value || '').trim()
      roles[key] = provider && model ? { provider, model } : null
    } else if (value) {
      try {
        const parsed = JSON.parse(value)
        roles[key] = parsed && parsed.provider && parsed.model ? { provider: parsed.provider, model: parsed.model } : null
      } catch {
        roles[key] = null
      }
    } else {
      roles[key] = null
    }
  }
  const v = await api('settings/set', { github: { repoDir, enabled }, roles })
  S.settings = v.settings || S.settings
  closeModal()
  toast('设置已保存')
}

/* ── modals, drawers, confirm ──────────────────────────── */

function modalShell(title, sub, bodyHtml, actionsHtml) {
  return `<div class="modal-overlay">
    <div class="modal-scrim" data-action="modal-close"></div>
    <div class="modal-card" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2>
      ${sub ? `<p class="modal-sub">${esc(sub)}</p>` : ''}
      ${bodyHtml}
      <div class="modal-actions">${actionsHtml || ''}</div>
    </div>
  </div>`
}

function openModal(html) {
  $('#modal-root').innerHTML = html
}

function closeModal() {
  $('#modal-root').innerHTML = ''
  S.modalConfirm = null
}

function confirmModal(title, sub, okLabel, onOk) {
  S.modalConfirm = onOk
  openModal(modalShell(title, sub, '',
    `<button class="tbtn" type="button" data-action="modal-close">取消</button><button class="tbtn primary" type="button" data-action="modal-confirm">${esc(okLabel)}</button>`))
}

function showScrim(show) {
  $('#scrim').hidden = !show
}

function closeDrawer(which) {
  if (which === 'history') $('#history-drawer').hidden = true
  if (which === 'files') $('#files-drawer').hidden = true
  const anyOpen = !$('#history-drawer').hidden || !$('#files-drawer').hidden
  if (!anyOpen) showScrim(false)
}

function closeAllDrawers() {
  closeDrawer('history')
  closeDrawer('files')
}

/* ── pane controls ─────────────────────────────────────── */

function swapPanes() {
  if (!S.project) return
  const c = $('#creator')
  const t = $('#tester')
  const ci = c.querySelector('.panel-in')
  const ti = t.querySelector('.panel-in')
  const before = { c: ci.getBoundingClientRect(), t: ti.getBoundingClientRect() }
  S.paneSwap = !S.paneSwap
  try {
    localStorage.setItem('ss:swap', S.paneSwap ? '1' : '0')
  } catch {
    /* ignore */
  }
  $('#main').classList.toggle('is-swapped', S.paneSwap)
  const after = { c: ci.getBoundingClientRect(), t: ti.getBoundingClientRect() }
  const anim = (el, b, a) => {
    const dx = b.left - a.left
    const dy = b.top - a.top
    if (!dx && !dy) return
    el.animate(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
      { duration: 280, easing: 'cubic-bezier(.16,1,.3,1)' },
    )
  }
  anim(ci, before.c, after.c)
  anim(ti, before.t, after.t)
}

function bindSplitter() {
  const sp = $('#splitter')
  let dragging = false
  sp.addEventListener('pointerdown', (e) => {
    if (window.innerWidth <= 1100) return
    dragging = true
    sp.classList.add('is-dragging')
    sp.setPointerCapture(e.pointerId)
    e.preventDefault()
  })
  sp.addEventListener('pointermove', (e) => {
    if (!dragging) return
    const main = $('#main')
    const r = main.getBoundingClientRect()
    const ratio = Math.min(0.7, Math.max(0.3, (e.clientX - r.left) / r.width))
    S.paneGrow = [ratio, 1 - ratio]
    $('#creator').style.flexGrow = String(S.paneGrow[0])
    $('#tester').style.flexGrow = String(S.paneGrow[1])
  })
  const end = () => {
    if (!dragging) return
    dragging = false
    sp.classList.remove('is-dragging')
    const ratio = S.paneGrow[0] / (S.paneGrow[0] + S.paneGrow[1])
    if (Math.abs(ratio - 0.5) <= 0.04) {
      S.paneGrow = [1, 1]
      $('#creator').style.flexGrow = '1'
      $('#tester').style.flexGrow = '1'
    }
  }
  sp.addEventListener('pointerup', end)
  sp.addEventListener('pointercancel', end)
  sp.addEventListener('dblclick', () => {
    S.paneGrow = [1, 1]
    $('#creator').style.flexGrow = '1'
    $('#tester').style.flexGrow = '1'
  })
}

/* ── events ────────────────────────────────────────────── */

function bindEvents() {
  $('#btn-history').addEventListener('click', openHistory)
  $('#btn-home').addEventListener('click', goHome)
  $('#btn-new-drawer').addEventListener('click', () => {
    closeAllDrawers()
    openNewProject()
  })
  $('#btn-swap').addEventListener('click', swapPanes)
  $('#btn-publish').addEventListener('click', openPublish)
  $('#btn-files').addEventListener('click', openFiles)
  $('#standard-toggle').addEventListener('click', () => {
    S.standardOpen = !S.standardOpen
    renderCreatorHead()
  })
  $('#creator-send').addEventListener('click', sendCreator)
  $('#creator-stop').addEventListener('click', stopCreator)
  $('#tester-stop').addEventListener('click', stopTester)
  $('#tester-accept').addEventListener('click', onAcceptClick)
  $('#tester-send').addEventListener('click', sendTester)
  $('#btn-reopen').addEventListener('click', reopenRound)
  $('#round-pill').addEventListener('click', openRoundPicker)
  $('#btn-new').addEventListener('click', openNewProject)
  $('#btn-import').addEventListener('click', async () => {
    await openHistory()
    const list = $('#inventory-list')
    if (list) list.scrollIntoView({ block: 'start' })
  })
  $('#btn-settings').addEventListener('click', openSettings)
  $('#btn-settings-top').addEventListener('click', openSettings)
  $('#file-new').addEventListener('click', openNewFile)
  $('#file-save').addEventListener('click', saveFile)
  $('#file-delete').addEventListener('click', deleteFile)

  const ci = $('#creator-input')
  ci.addEventListener('input', () => {
    S.drafts.creator = ci.value
    autoGrow(ci)
  })
  ci.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      sendCreator()
    }
  })
  const ti = $('#tester-input')
  ti.addEventListener('input', () => {
    S.drafts.tester = ti.value
    autoGrow(ti)
  })
  ti.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      sendTester()
    }
  })
  $('#history-search').addEventListener('input', (e) => {
    S.historyQuery = e.target.value || ''
    renderHistoryLists()
  })
  $('#file-content').addEventListener('input', (e) => {
    S.files.content = e.target.value
    renderFileDirty()
  })

  document.addEventListener('click', onDocumentClick)
  document.addEventListener('input', (e) => {
    const t = e.target
    if (t && t.classList && t.classList.contains('sc-reason-input')) {
      const key = t.getAttribute('data-note-key')
      if (key) S.scoreDrafts[key] = t.value
    }
  })
  document.addEventListener('change', (e) => {
    const t = e.target
    if (t && t.id === 'pub-github' && S.publish) {
      S.publish.syncGithub = Boolean(t.checked)
      renderPublishModal()
      return
    }
    if (!t || !t.id || !/^st-role-(creator|auditor|tester)-select$/.test(t.id)) return
    const key = t.id.replace(/^st-role-/, '').replace(/-select$/, '')
    const box = document.getElementById(`st-role-${key}-custom`)
    if (box) box.hidden = t.value !== '__custom__'
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal()
  })
  bindSplitter()
}

async function onDocumentClick(e) {
  const closeEl = e.target.closest('[data-close]')
  if (closeEl) {
    closeDrawer(closeEl.getAttribute('data-close'))
    return
  }
  const el = e.target.closest('[data-action]')
  if (!el) return
  const action = el.getAttribute('data-action')
  try {
    switch (action) {
      case 'modal-close':
        closeModal()
        break
      case 'open-settings':
        await openSettings()
        break
      case 'modal-confirm': {
        const fn = S.modalConfirm
        closeModal()
        if (fn) await fn()
        break
      }
      case 'open-project':
        await switchProject(el.getAttribute('data-id'))
        break
      case 'delete-project':
        e.stopPropagation()
        deleteProjectFlow(el.getAttribute('data-id'))
        break
      case 'import-skill':
        await importSkill(el.getAttribute('data-name'))
        break
      case 'versions':
        openVersions()
        break
      case 'scroll-report':
        scrollToReport()
        break
      case 'view-round':
        await selectRound(Number(el.getAttribute('data-round')))
        break
      case 'view-current-round': {
        const cur = S.v2?.trial?.n ?? (openRoundOf(S.project) || latestRoundOf(S.project))?.n
        if (cur) await selectRound(cur)
        break
      }
      case 'open-files':
        await openFiles()
        break
      case 'make-variant':
        openVariant()
        break
      case 'from-version':
        confirmFromVersion(Number(el.getAttribute('data-version')))
        break
      case 'restore-original':
        restoreOriginal()
        break
      case 'file-open':
        await openFile(el.getAttribute('data-path'))
        break
      case 'publish-mode':
        S.publish.mode = el.getAttribute('data-mode')
        renderPublishModal()
        break
      case 'publish-confirm':
        await submitPublish()
        break
      case 'new-project-submit':
        await submitNewProject()
        break
      case 'settings-submit':
        await submitSettings()
        break
      case 'variant-submit':
        await submitVariant()
        break
      case 'newfile-submit':
        await submitNewFile()
        break
      case 'send-tester':
        await sendSnippetToTester(el.getAttribute('data-snippet'))
        break
      case 'pick-option': {
        const block = el.closest('.q-block')
        if (block) {
          const input = block.querySelector('.q-input')
          if (input) input.value = el.getAttribute('data-label') || ''
          block.querySelectorAll('.q-opt').forEach((btn) => btn.classList.toggle('is-on', btn === el))
        }
        break
      }
      case 'submit-answers':
        await submitAnswers(el)
        break
      case 'stop-creator':
        await stopCreator()
        break
      case 'human-score':
        await submitHumanScore(el)
        break
      case 'memory-add': {
        const scope = el.getAttribute('data-scope') === 'project' ? 'project' : 'global'
        const input = document.getElementById(scope === 'project' ? 'st-memory-text-project' : 'st-memory-text')
        const text = (input?.value || '').trim()
        if (!text) {
          toast('先写一句记忆', true)
          break
        }
        await api('memory/add', { id: S.project?.id, scope, text })
        if (input) input.value = ''
        await refreshMemoryPanel()
        toast('已记住')
        break
      }
      case 'memory-delete': {
        const scope = el.getAttribute('data-scope') === 'project' ? 'project' : 'global'
        const entryId = el.getAttribute('data-entry-id') || ''
        await api('memory/delete', { id: S.project?.id, scope, entryId })
        await refreshMemoryPanel()
        toast('已删除')
        break
      }
      default:
        break
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), true)
  }
}

/* ── boot ──────────────────────────────────────────────── */
init()
