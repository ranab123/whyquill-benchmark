import {
  deleteSession,
  estimateStorageStats,
  getSession,
  listSessions,
  saveSession,
  stripSessionScreenshots
} from './shared/db.js'
import {
  buildExportBundle,
  buildTaskCorpusBundle,
  buildTaskPlaybookMarkdown,
  saveBundleToFolder,
  saveCorpusBundleToFolder
} from './shared/exporter.js'
import { classifyStepOpportunity } from './shared/observer-engine.js'
import { redactSensitiveText, sanitizeDecisionNote } from './shared/privacy.js'

const $ = id => document.getElementById(id)

let allSessions = []
let currentSession = null
let activeStepIdx = 0
let activeView = 'trace' // 'trace' | 'corpus'
let corpusOutcomeFilter = 'all'
let stripShotsOnExport = false
let redactingMode = false
let stepNoteOpen = false

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function downloadTextFile(filename, content, mime = 'text/plain') {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function getTaskSessions(taskSlug) {
  return allSessions.filter(s => (s.taskSlug || 'untitled-task') === taskSlug)
}

function outcomeLabel(outcome) {
  if (outcome === 'success') return 'Success'
  if (outcome === 'edge_case') return 'Edge Case'
  if (outcome === 'escalated') return 'Escalated'
  return ''
}

/**
 * Permanently burns normalized [0..1] redaction rectangles onto a screenshot PNG via Canvas
 * so exported Replay.html and screenshots/*.png NEVER contain raw unredacted pixels.
 */
async function bakeRedactedScreenshot(rawDataUrl, redactions = []) {
  if (!rawDataUrl || !redactions.length) return null
  return new Promise(resolve => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth || img.width
      canvas.height = img.naturalHeight || img.height
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      ctx.fillStyle = '#0F1116'
      for (const r of redactions) {
        ctx.fillRect(
          Math.round(r.x * canvas.width),
          Math.round(r.y * canvas.height),
          Math.round(r.w * canvas.width),
          Math.round(r.h * canvas.height)
        )
      }
      resolve(canvas.toDataURL('image/png'))
    }
    img.onerror = () => resolve(null)
    img.src = rawDataUrl
  })
}

function renderSidebar() {
  const sidebar = $('sidebar')
  const foot = $('storage-foot')
  const stats = estimateStorageStats(allSessions)

  foot.innerHTML =
    `<div>STORAGE: ${stats.totalLabel} · ${stats.screenshotCount} shot${stats.screenshotCount === 1 ? '' : 's'}</div>` +
    (stats.screenshotCount > 0
      ? '<button id="btn-strip-all-shots" type="button">Strip All Screenshots</button>'
      : '')

  const stripAllBtn = document.getElementById('btn-strip-all-shots')
  if (stripAllBtn) {
    stripAllBtn.addEventListener('click', async () => {
      if (
        !confirm(
          `Remove all ${stats.screenshotCount} stored screenshots (${stats.screenshotLabel}) to free browser space? Text, actions, and Q&A notes will be kept.`
        )
      ) {
        return
      }
      for (const s of allSessions) {
        stripSessionScreenshots(s)
        await saveSession(s)
      }
      allSessions = await listSessions()
      if (currentSession) currentSession = await getSession(currentSession.sessionId)
      renderSidebar()
      renderWorkspace()
    })
  }

  if (!allSessions.length) {
    sidebar.innerHTML =
      '<div style="font:500 12px/1.5 var(--mono);color:var(--muted)">No recorded traces yet.</div>'
    return
  }

  const groups = new Map()
  for (const s of allSessions) {
    const slug = s.taskSlug || 'untitled-task'
    if (!groups.has(slug)) groups.set(slug, [])
    groups.get(slug).push(s)
  }

  sidebar.innerHTML = ''
  let groupIdx = 0
  for (const [slug, items] of groups.entries()) {
    groupIdx += 1
    const head = document.createElement('div')
    head.className = 'folder-title'
    head.innerHTML =
      `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${String(groupIdx).padStart(2, '0')} / ${esc(slug)}/</span>` +
      `<span>${items.length}</span>`
    sidebar.appendChild(head)

    for (const s of items) {
      const btn = document.createElement('button')
      btn.className = `sess-btn ${currentSession?.sessionId === s.sessionId && activeView === 'trace' ? 'active' : ''}`
      const qCount = (s.interviews || []).filter(iv => iv.selected && !iv.deleted).length
      const ansCount = (s.interviews || []).filter(iv => iv.selected && iv.rawAnswer && !iv.deleted).length
      const activeSteps = (s.events || []).filter(e => !e.deleted).length
      const outTag = s.outcome ? `<span class="out-tag ${esc(s.outcome)}">${esc(outcomeLabel(s.outcome))}</span>` : ''
      btn.innerHTML =
        `<div class="sess-top"><b>${esc(s.taskTitle)}</b>${outTag}</div>` +
        `<small>${String(activeSteps).padStart(2, '0')} STEPS · ${ansCount}/${qCount} Q&amp;A · ${new Date(s.createdAt).toLocaleDateString()}</small>`
      btn.onclick = () => selectSession(s.sessionId)
      sidebar.appendChild(btn)
    }
  }
}

function renderViewTabs(taskSessionsCount) {
  return `
    <div class="view-tabs" role="tablist">
      <button type="button" id="tab-trace" class="view-tab ${activeView === 'trace' ? 'active' : ''}">Trace Review</button>
      <button type="button" id="tab-corpus" class="view-tab ${activeView === 'corpus' ? 'active' : ''}">Task Corpus &amp; Playbook (${taskSessionsCount})</button>
    </div>
  `
}

function bindViewTabs() {
  $('tab-trace')?.addEventListener('click', () => {
    activeView = 'trace'
    renderSidebar()
    renderWorkspace()
  })
  $('tab-corpus')?.addEventListener('click', () => {
    activeView = 'corpus'
    renderSidebar()
    renderWorkspace()
  })
}

function renderCorpusWorkspace() {
  const ws = $('workspace')
  const taskSlug = currentSession.taskSlug || 'untitled-task'
  const taskSessions = getTaskSessions(taskSlug)
  const corpus = buildTaskCorpusBundle(taskSessions, {
    outcomeFilter: corpusOutcomeFilter,
    stripScreenshots: stripShotsOnExport
  })
  const playbook = corpus.rootFiles['PLAYBOOK.md']
  const cm = corpus.corpusManifest

  ws.innerHTML = `
    ${renderViewTabs(taskSessions.length)}
    <div class="toolbar">
      <div>
        <div class="kicker">TASK CORPUS · ${esc(taskSlug)}/</div>
        <h2>${esc(corpus.taskTitle)}</h2>
        <div class="meta-pills">
          <span class="chip path">${cm.traceCount} OF ${taskSessions.length} TRACES INCLUDED</span>
          <span class="chip">${cm.totalSteps} STEPS</span>
          <span class="chip ${cm.totalQuestionsAnswered ? 'ok' : 'warn'}">${cm.totalQuestionsAnswered} VERIFIED RULES</span>
          <span class="chip ${corpus.secretAudit.ok ? 'ok' : 'warn'}">${corpus.secretAudit.ok ? '&#10003; 0 SECRETS DETECTED' : 'REDACTION CHECK NEEDED'}</span>
        </div>
        <div class="corpus-controls">
          <label style="font:600 10px/1 var(--mono);text-transform:uppercase;letter-spacing:.08em;color:var(--muted)">
            Filter:
            <select id="corpus-outcome-filter" style="margin-left:6px">
              <option value="all" ${corpusOutcomeFilter === 'all' ? 'selected' : ''}>All outcomes (${taskSessions.length})</option>
              <option value="success" ${corpusOutcomeFilter === 'success' ? 'selected' : ''}>Success only</option>
              <option value="edge_case" ${corpusOutcomeFilter === 'edge_case' ? 'selected' : ''}>Edge Case only</option>
              <option value="escalated" ${corpusOutcomeFilter === 'escalated' ? 'selected' : ''}>Escalated only</option>
            </select>
          </label>
          <label class="corpus-check">
            <input type="checkbox" id="chk-strip-export" ${stripShotsOnExport ? 'checked' : ''} />
            Strip screenshots on export
          </label>
        </div>
        <div id="corpus-status" class="toast"></div>
      </div>
      <div class="actions">
        <button id="btn-export-corpus" class="btn primary"><span>Export Task Corpus (${cm.traceCount})</span><span class="arr">&rarr;</span></button>
        <button id="btn-dl-corpus-tinker" class="btn dark"><span>Tinker JSONL</span><span class="arr">&#8599;</span></button>
        <button id="btn-dl-corpus-openai" class="btn"><span>OpenAI JSONL</span><span class="arr">&#8599;</span></button>
        <button id="btn-dl-tinker-py" class="btn"><span>train_tinker.py</span><span class="arr">&#8599;</span></button>
        <button id="btn-dl-playbook" class="btn"><span>PLAYBOOK.md</span><span class="arr">&#8599;</span></button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h3>Distilled Playbook &amp; Agent Prompt</h3>
        <div style="display:flex;gap:8px">
          <button id="btn-copy-playbook" class="btn sm dark">Copy Playbook</button>
        </div>
      </div>
      <pre class="playbook-pre">${esc(playbook)}</pre>
    </div>
  `

  bindViewTabs()

  $('corpus-outcome-filter').addEventListener('change', e => {
    corpusOutcomeFilter = e.target.value
    renderWorkspace()
  })
  $('chk-strip-export').addEventListener('change', e => {
    stripShotsOnExport = e.target.checked
    renderWorkspace()
  })

  $('btn-copy-playbook').addEventListener('click', async () => {
    await navigator.clipboard.writeText(playbook)
    $('btn-copy-playbook').textContent = 'Copied!'
    setTimeout(() => {
      if ($('btn-copy-playbook')) $('btn-copy-playbook').textContent = 'Copy Playbook'
    }, 1500)
  })

  $('btn-dl-playbook').addEventListener('click', () => {
    downloadTextFile(`${taskSlug}-PLAYBOOK.md`, playbook, 'text/markdown')
  })

  $('btn-dl-corpus-tinker').addEventListener('click', () => {
    downloadTextFile(`${taskSlug}-tinker-sft.jsonl`, corpus.rootFiles['corpus-tinker-sft.jsonl'], 'application/jsonl')
  })

  $('btn-dl-corpus-openai').addEventListener('click', () => {
    downloadTextFile(`${taskSlug}-openai-sft.jsonl`, corpus.rootFiles['corpus-openai-sft.jsonl'], 'application/jsonl')
  })

  $('btn-dl-tinker-py').addEventListener('click', () => {
    downloadTextFile('train_tinker.py', corpus.rootFiles['train_tinker.py'], 'text/x-python')
  })

  $('btn-export-corpus').addEventListener('click', async () => {
    if (!corpus.sessionBundles.length) {
      $('corpus-status').textContent = 'NO TRACES MATCH THE SELECTED OUTCOME FILTER.'
      $('corpus-status').style.color = '#E11D48'
      return
    }
    if (!corpus.secretAudit.ok) {
      $('corpus-status').textContent = `BLOCKED EXPORT: ${corpus.secretAudit.issues.join('; ')}`
      $('corpus-status').style.color = '#E11D48'
      return
    }
    try {
      const rootHandle = await window.showDirectoryPicker({ mode: 'readwrite' })
      const rel = await saveCorpusBundleToFolder(corpus, rootHandle)
      $('corpus-status').textContent =
        `SAVED CORPUS (${cm.traceCount} TRACES) TO ${rel} (tinker-sft, openai-sft, train_tinker.py, PLAYBOOK.md & all session folders)`
      $('corpus-status').style.color = '#059669'
    } catch (err) {
      if (err?.name !== 'AbortError') {
        $('corpus-status').textContent = `CORPUS EXPORT FAILED: ${err.message}`
        $('corpus-status').style.color = '#E11D48'
      }
    }
  })
}

function renderWorkspace() {
  const ws = $('workspace')
  if (!currentSession) {
    ws.innerHTML =
      '<div class="empty-state"><div class="kicker">QUILL TRACE LIBRARY</div>' +
      '<h3>Select a trace from the left folder tree</h3>' +
      '<p>Every trace is organized by task title and stays 100% local on your device until you export it.</p></div>'
    return
  }

  const taskSlug = currentSession.taskSlug || 'untitled-task'
  const taskSessions = getTaskSessions(taskSlug)

  if (activeView === 'corpus') {
    renderCorpusWorkspace()
    return
  }

  const bundlePreview = buildExportBundle(currentSession, { stripScreenshots: stripShotsOnExport })
  const activeEvents = currentSession.events || []
  const interviews = (currentSession.interviews || []).filter(iv => iv.selected && !iv.deleted)
  const answered = interviews.filter(iv => iv.rawAnswer && iv.rawAnswer.trim()).length
  const hasAnyShots = activeEvents.some(e => e.pre?.screenshotDataUrl || e.post?.screenshotDataUrl)

  ws.innerHTML = `
    ${renderViewTabs(taskSessions.length)}
    <div class="toolbar">
      <div>
        <div class="kicker">TASK TRACE · ${esc((currentSession.policyId || '').replaceAll('_', ' '))}</div>
        <h2>${esc(currentSession.taskTitle)}</h2>
        <div class="meta-pills">
          <span class="chip path">${esc(currentSession.taskSlug)}/${esc(currentSession.sessionId)}</span>
          <span class="chip">${activeEvents.filter(e => !e.deleted).length} ACTIVE STEPS</span>
          <span class="chip ${answered === interviews.length && interviews.length ? 'ok' : 'warn'}">${answered}/${interviews.length} Q&amp;A ANSWERED</span>
          <span class="chip ${bundlePreview.secretAudit.ok ? 'ok' : 'warn'}">${bundlePreview.secretAudit.ok ? '&#10003; 0 SECRETS DETECTED' : 'REDACTION CHECK NEEDED'}</span>
        </div>
        <div class="outcome-bar">
          <span class="outcome-lbl">Outcome:</span>
          <button type="button" class="outcome-btn success ${currentSession.outcome === 'success' ? 'active' : ''}" data-outcome="success">Success</button>
          <button type="button" class="outcome-btn edge_case ${currentSession.outcome === 'edge_case' ? 'active' : ''}" data-outcome="edge_case">Edge Case</button>
          <button type="button" class="outcome-btn escalated ${currentSession.outcome === 'escalated' ? 'active' : ''}" data-outcome="escalated">Escalated</button>
          <label class="corpus-check" style="margin-left:10px">
            <input type="checkbox" id="chk-strip-trace-export" ${stripShotsOnExport ? 'checked' : ''} />
            Strip screenshots on export
          </label>
        </div>
        <div id="export-status" class="toast"></div>
      </div>
      <div class="actions">
        <button id="btn-export-folder" class="btn primary"><span>Save Trace to Folder</span><span class="arr">&rarr;</span></button>
        <button id="btn-dl-tinker" class="btn dark"><span>Tinker JSONL</span><span class="arr">&#8599;</span></button>
        <button id="btn-dl-openai" class="btn"><span>OpenAI JSONL</span><span class="arr">&#8599;</span></button>
        <button id="btn-dl-replay" class="btn"><span>Replay.html</span><span class="arr">&#8599;</span></button>
        ${hasAnyShots ? '<button id="btn-strip-trace-shots" class="btn">Strip Screenshots</button>' : ''}
        <button id="btn-del-session" class="btn danger">Delete</button>
      </div>
    </div>

    <div class="panel dark">
      <div class="panel-head">
        <h3>Selective Interview &amp; Why Notes</h3>
        <span class="panel-sub">${interviews.filter(i => i.source !== 'user_initiated').length}/3 INTERVIEWER · ${interviews.filter(i => i.source === 'user_initiated').length} MANUAL</span>
      </div>
      <div id="qa-container"></div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h3>Captured Steps &amp; Privacy Review</h3>
        <span class="panel-sub">INSPECT · REDACT SCREENSHOTS · ADD NOTES · EXCLUDE STEPS</span>
      </div>
      <div class="steps-grid">
        <div class="step-list" id="step-list"></div>
        <div id="step-detail" class="step-detail-box"></div>
      </div>
    </div>
  `

  bindViewTabs()

  // Outcome tag buttons
  ws.querySelectorAll('.outcome-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const val = btn.dataset.outcome
      currentSession.outcome = currentSession.outcome === val ? null : val
      await saveSession(currentSession)
      allSessions = await listSessions()
      renderSidebar()
      renderWorkspace()
    })
  })

  $('chk-strip-trace-export').addEventListener('change', e => {
    stripShotsOnExport = e.target.checked
  })

  $('btn-strip-trace-shots')?.addEventListener('click', async () => {
    if (!confirm('Remove stored screenshots from this trace? Text, actions, and Q&A notes remain intact.')) return
    stripSessionScreenshots(currentSession)
    await saveSession(currentSession)
    allSessions = await listSessions()
    renderSidebar()
    renderWorkspace()
  })

  // Render Q&A cards
  const qaBox = $('qa-container')
  if (!interviews.length) {
    qaBox.innerHTML =
      '<p style="color:#9DA4B2;margin:0;font-size:13.5px">No questions or notes yet. Select any step below and click <b>+ Add Why Note</b> to add a decision rule.</p>'
  } else {
    interviews.forEach((iv, idx) => {
      const div = document.createElement('div')
      div.className = 'qa-item'
      const ev = activeEvents.find(e => e.step === iv.step)
      const stepPadded = String(iv.step).padStart(2, '0')
      const isUser = iv.source === 'user_initiated'
      div.innerHTML = `
        <div class="qa-meta">
          <span>
            <span class="src-badge ${isUser ? 'user' : ''}">${isUser ? '+ WHY NOTE' : `Q${idx + 1}`}</span>
            STEP ${stepPadded} · ${esc(ev?.action?.controlLabel || iv.category)}
          </span>
          <span>${isUser ? 'USER INITIATED' : `SCORE ${iv.score} (GATE ${iv.threshold}) · ${esc(iv.policyId.replaceAll('_', ' '))}`}</span>
        </div>
        <div class="qa-q">${esc(iv.question)}</div>
        <textarea data-step="${iv.step}" placeholder="Explain the decisive visible cue, rule, or exception in 1–2 sentences...">${esc(iv.rawAnswer || '')}</textarea>
        <div class="qa-foot">
          <div style="display:flex;gap:8px;align-items:center">
            <button class="btn primary sm btn-save-ans" data-step="${iv.step}"><span>Save Answer &amp; Update Note</span><span class="arr">&rarr;</span></button>
            <button class="btn ghost-dark sm btn-dismiss-q" data-step="${iv.step}">Dismiss</button>
          </div>
          <span class="qa-state">${iv.answeredAt ? 'SAVED' : iv.snoozed ? 'SNOOZED FROM LIVE RECORDING' : 'AWAITING ANSWER'}</span>
        </div>
        ${iv.decisionNote ? `<div class="note-preview"><strong>NORMALIZED PRE-ACTION NOTE (&le;40W)</strong>${esc(iv.decisionNote)}</div>` : ''}
      `
      qaBox.appendChild(div)
    })

    qaBox.querySelectorAll('.btn-save-ans').forEach(btn => {
      btn.addEventListener('click', async () => {
        const step = Number(btn.dataset.step)
        const ta = qaBox.querySelector(`textarea[data-step="${step}"]`)
        const iv = currentSession.interviews.find(r => r.step === step && !r.deleted)
        if (!iv) return
        const cleanRaw = redactSensitiveText(ta.value || '').text.trim()
        iv.rawAnswer = cleanRaw
        iv.decisionNote = cleanRaw ? sanitizeDecisionNote(cleanRaw, { maxWords: 40 }) : ''
        iv.snoozed = false
        iv.answeredAt = cleanRaw ? new Date().toISOString() : null
        await saveSession(currentSession)
        allSessions = await listSessions()
        renderSidebar()
        renderWorkspace()
      })
    })

    qaBox.querySelectorAll('.btn-dismiss-q').forEach(btn => {
      btn.addEventListener('click', async () => {
        const step = Number(btn.dataset.step)
        const iv = currentSession.interviews.find(r => r.step === step && !r.deleted)
        if (!iv) return
        iv.deleted = true
        await saveSession(currentSession)
        allSessions = await listSessions()
        renderSidebar()
        renderWorkspace()
      })
    })
  }

  // Render Step List + Step Detail (with +Add Why Note & Click-and-Drag Screenshot Redaction)
  const stepList = $('step-list')
  const renderStepDetail = idx => {
    activeStepIdx = idx
    Array.from(stepList.children).forEach((el, i) => el.classList.toggle('active', i === idx))
    const ev = activeEvents[idx]
    const detail = $('step-detail')
    if (!ev) {
      detail.innerHTML = '<p style="color:var(--muted);margin:0">No steps recorded.</p>'
      return
    }
    const stepPadded = String(ev.step).padStart(2, '0')
    const existingIv = interviews.find(iv => iv.step === ev.step)
    const redactions = Array.isArray(ev.pre?.redactions) ? ev.pre.redactions : []
    const rawShot =
      typeof ev.pre?.screenshotDataUrl === 'string' && ev.pre.screenshotDataUrl.startsWith('data:image/')
        ? ev.pre.screenshotDataUrl
        : null

    detail.innerHTML = `
      <div class="step-detail-head">
        <h4>Step ${stepPadded} · ${esc(ev.action?.type)}: ${esc(ev.action?.controlLabel)}</h4>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${!existingIv ? `<button id="btn-open-step-note" class="btn sm primary">${stepNoteOpen ? 'Close Note' : '+ Add Why Note'}</button>` : ''}
          <button id="btn-toggle-del-step" class="btn sm ${ev.deleted ? 'dark' : 'danger'}">${ev.deleted ? 'Restore Step' : 'Exclude Step'}</button>
        </div>
      </div>

      ${stepNoteOpen && !existingIv ? `
        <div class="step-note-composer">
          <div style="font:600 10.5px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:#9BB8FF">ADD WHY NOTE FOR STEP ${stepPadded}</div>
          <textarea id="step-note-input" placeholder="Explain the decisive rule, cue, or exception for this step in 1–2 sentences..."></textarea>
          <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:8px">
            <button id="btn-cancel-step-note" class="btn sm ghost-dark">Cancel</button>
            <button id="btn-save-step-note" class="btn sm primary">Save Note &rarr;</button>
          </div>
        </div>
      ` : ''}

      <div class="detail-meta">
        PAGE: ${esc(ev.pre?.title)} (${esc(ev.pre?.urlHost)})
        ${ev.action?.inputValue ? ` · VALUE: <code>${esc(ev.action.inputValue)}</code>` : ''}
      </div>

      ${rawShot ? `
        <div class="shot-bar">
          <span class="section-label">Pre-action screenshot ${redactions.length ? `· ${redactions.length} REDACTED` : ''}</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" id="btn-toggle-redact" class="btn sm ${redactingMode ? 'primary' : ''}">${redactingMode ? 'Done Redacting' : 'Redact Area'}</button>
            ${redactions.length ? '<button type="button" id="btn-undo-redact" class="btn sm">Undo Box</button><button type="button" id="btn-clear-redact" class="btn sm danger">Clear</button>' : ''}
          </div>
        </div>
        ${redactingMode ? '<div style="font:500 11px/1.3 var(--mono);color:var(--blue);margin-bottom:6px">DRAG OVER SENSITIVE REGIONS TO PERMANENTLY BLACK THEM OUT ON EXPORT</div>' : ''}
        <div class="shot-wrap">
          <div class="shot-stage ${redactingMode ? 'redacting' : ''}" id="shot-stage">
            <img class="shot" id="shot-img" src="${rawShot}" draggable="false" />
            <div class="redact-layer" id="redact-layer">
              ${redactions
                .map(
                  r =>
                    `<div class="redact-box" style="left:${(r.x * 100).toFixed(3)}%;top:${(r.y * 100).toFixed(3)}%;width:${(r.w * 100).toFixed(3)}%;height:${(r.h * 100).toFixed(3)}%"></div>`
                )
                .join('')}
            </div>
          </div>
        </div>
      ` : ''}

      <div class="section-label" style="margin-top:14px;margin-bottom:6px">Redacted visible text excerpt</div>
      <pre>${esc((ev.pre?.visible || '').slice(0, 1800))}</pre>
    `

    $('btn-toggle-del-step').addEventListener('click', async () => {
      ev.deleted = !ev.deleted
      await saveSession(currentSession)
      renderWorkspace()
    })

    $('btn-open-step-note')?.addEventListener('click', () => {
      stepNoteOpen = !stepNoteOpen
      renderStepDetail(idx)
    })
    $('btn-cancel-step-note')?.addEventListener('click', () => {
      stepNoteOpen = false
      renderStepDetail(idx)
    })
    $('btn-save-step-note')?.addEventListener('click', async () => {
      const ta = $('step-note-input')
      const cleanRaw = redactSensitiveText(ta?.value || '').text.trim()
      if (!cleanRaw) return ta?.focus()
      const opp = classifyStepOpportunity(ev)
      currentSession.interviews = currentSession.interviews || []
      currentSession.interviews.push({
        step: ev.step,
        stepId: ev.stepId,
        source: 'user_initiated',
        policyId: 'manual_note',
        eligible: true,
        category: opp.category || 'manual_note',
        subgoal: opp.subgoal || 'general_work',
        score: 1,
        threshold: 0,
        selected: true,
        question: `Why did "${ev.action?.controlLabel || ev.action?.type || 'this step'}" matter here?`,
        rawAnswer: cleanRaw,
        decisionNote: sanitizeDecisionNote(cleanRaw, { maxWords: 40 }),
        askedLive: false,
        snoozed: false,
        answeredAt: new Date().toISOString()
      })
      stepNoteOpen = false
      await saveSession(currentSession)
      allSessions = await listSessions()
      renderSidebar()
      renderWorkspace()
    })

    // Click-and-drag screenshot redaction
    $('btn-toggle-redact')?.addEventListener('click', () => {
      redactingMode = !redactingMode
      renderStepDetail(idx)
    })

    const updateRedactionsAndBake = async nextBoxes => {
      ev.pre.redactions = nextBoxes
      ev.pre.redactedScreenshotDataUrl = nextBoxes.length
        ? await bakeRedactedScreenshot(ev.pre.screenshotDataUrl, nextBoxes)
        : null
      await saveSession(currentSession)
      allSessions = await listSessions()
      renderSidebar()
      renderStepDetail(idx)
    }

    $('btn-undo-redact')?.addEventListener('click', () => {
      updateRedactionsAndBake(redactions.slice(0, -1))
    })
    $('btn-clear-redact')?.addEventListener('click', () => {
      updateRedactionsAndBake([])
    })

    const layer = $('redact-layer')
    if (layer && redactingMode) {
      layer.addEventListener('pointerdown', startEv => {
        startEv.preventDefault()
        const rect = layer.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        const sx = Math.max(0, Math.min(1, (startEv.clientX - rect.left) / rect.width))
        const sy = Math.max(0, Math.min(1, (startEv.clientY - rect.top) / rect.height))
        const draft = document.createElement('div')
        draft.className = 'redact-draft'
        layer.appendChild(draft)

        let box = { x: sx, y: sy, w: 0, h: 0 }
        const onMove = moveEv => {
          const cx = Math.max(0, Math.min(1, (moveEv.clientX - rect.left) / rect.width))
          const cy = Math.max(0, Math.min(1, (moveEv.clientY - rect.top) / rect.height))
          box = {
            x: Math.min(sx, cx),
            y: Math.min(sy, cy),
            w: Math.abs(cx - sx),
            h: Math.abs(cy - sy)
          }
          draft.style.left = `${box.x * 100}%`
          draft.style.top = `${box.y * 100}%`
          draft.style.width = `${box.w * 100}%`
          draft.style.height = `${box.h * 100}%`
        }
        const onUp = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          draft.remove()
          if (box.w >= 0.01 && box.h >= 0.01) {
            updateRedactionsAndBake([...redactions, box])
          }
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      })
    }
  }

  activeEvents.forEach((ev, i) => {
    const iv = interviews.find(r => r.step === ev.step)
    const row = document.createElement('div')
    row.className = `step-row ${ev.deleted ? 'deleted' : ''} ${i === activeStepIdx ? 'active' : ''}`
    const badge = iv
      ? `<span class="step-q-tag ${iv.source === 'user_initiated' ? 'user' : ''}">${iv.source === 'user_initiated' ? 'NOTE' : 'Q&amp;A'}</span>`
      : ''
    row.innerHTML = `
      <div style="min-width:0;width:100%">
        <div class="step-num"><span>STEP ${String(ev.step).padStart(2, '0')}</span>${badge}</div>
        <div class="step-lbl">${esc(ev.action?.controlLabel || ev.action?.type)}</div>
      </div>
    `
    row.onclick = () => {
      stepNoteOpen = false
      renderStepDetail(i)
    }
    stepList.appendChild(row)
  })
  if (activeEvents.length) renderStepDetail(Math.min(activeStepIdx, activeEvents.length - 1))

  $('btn-export-folder').addEventListener('click', async () => {
    const bundle = buildExportBundle(currentSession, { stripScreenshots: stripShotsOnExport })
    if (!bundle.secretAudit.ok) {
      $('export-status').textContent = `BLOCKED EXPORT: ${bundle.secretAudit.issues.join('; ')}`
      $('export-status').style.color = '#E11D48'
      return
    }
    try {
      const rootHandle = await window.showDirectoryPicker({ mode: 'readwrite' })
      const rel = await saveBundleToFolder(bundle, rootHandle)
      $('export-status').textContent = `SAVED RICH TRACE BUNDLE TO ${rel}/`
      $('export-status').style.color = '#059669'
    } catch (err) {
      if (err?.name !== 'AbortError') {
        $('export-status').textContent = `FOLDER EXPORT FAILED: ${err.message}`
        $('export-status').style.color = '#E11D48'
      }
    }
  })

  $('btn-dl-tinker').addEventListener('click', () => {
    const bundle = buildExportBundle(currentSession, { stripScreenshots: stripShotsOnExport })
    downloadTextFile(`${bundle.taskSlug}-${bundle.sessionId}-tinker-sft.jsonl`, bundle.files['tinker-sft.jsonl'], 'application/jsonl')
  })

  $('btn-dl-openai').addEventListener('click', () => {
    const bundle = buildExportBundle(currentSession, { stripScreenshots: stripShotsOnExport })
    downloadTextFile(`${bundle.taskSlug}-${bundle.sessionId}-openai-sft.jsonl`, bundle.files['openai-sft.jsonl'], 'application/jsonl')
  })

  $('btn-dl-replay').addEventListener('click', () => {
    const bundle = buildExportBundle(currentSession, { stripScreenshots: stripShotsOnExport })
    downloadTextFile(`${bundle.taskSlug}-${bundle.sessionId}-Replay.html`, bundle.files['Replay.html'], 'text/html')
  })

  $('btn-del-session').addEventListener('click', async () => {
    if (!confirm(`Delete "${currentSession.taskTitle}" permanently from local browser storage?`)) return
    await deleteSession(currentSession.sessionId)
    allSessions = await listSessions()
    currentSession = allSessions[0] || null
    activeStepIdx = 0
    renderSidebar()
    renderWorkspace()
  })
}

async function selectSession(sessionId) {
  currentSession = await getSession(sessionId)
  activeStepIdx = 0
  activeView = 'trace'
  redactingMode = false
  stepNoteOpen = false
  renderSidebar()
  renderWorkspace()
}

async function init() {
  allSessions = await listSessions()
  const params = new URLSearchParams(location.search)
  const reqId = params.get('session')
  if (reqId) {
    currentSession = await getSession(reqId)
  } else if (allSessions.length) {
    currentSession = allSessions[0]
  }
  renderSidebar()
  renderWorkspace()
}

init()
