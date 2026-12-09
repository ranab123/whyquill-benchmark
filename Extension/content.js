/**
 * QUILL Content Script — Draggable floating side widget (Shadow DOM) + clean DOM recorder.
 *
 * Strictly isolated inside `#quill-shadow-host` so:
 * 1) Host page styles never break the floating bar or interview card.
 * 2) Recorded DOM/ARIA observations strictly exclude `#quill-shadow-host`.
 * 3) Password / credit-card / secret fields are NEVER recorded.
 */

(() => {
  if (window.__quillInjected) return
  window.__quillInjected = true

  const HOST_ID = 'quill-shadow-host'
  const SENSITIVE_FIELD_RX =
    /pass(word|code|phrase)|secret|token|api[-_]?key|auth|ssn|social[-_]?sec|credit|card[-_]?num|cvv|cvc|iban|routing|bank[-_]?acct|pin\b/i
  const SENSITIVE_AC_RX = /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-name/i

  let state = { recording: false, paused: false, stepCount: 0, questionsAsked: 0, maxQuestions: 3 }
  let activePrompt = null
  let manualNoteOpen = false
  let inlineNotice = ''
  let lastPreShot = null
  let recognition = null
  let isListening = false
  let dockSide = 'right' // 'right' | 'left'
  let customPos = null // { left, top } when dragged

  function isInsideWidget(el) {
    if (!el) return false
    const host = document.getElementById(HOST_ID)
    return Boolean(host && (el === host || host.contains(el)))
  }

  function isSensitiveEl(el) {
    if (!el) return false
    const type = String(el.type || '').toLowerCase()
    if (type === 'password') return true
    const ac = String(el.getAttribute?.('autocomplete') || '')
    if (SENSITIVE_AC_RX.test(ac)) return true
    const meta = `${el.name || ''} ${el.id || ''} ${el.getAttribute?.('aria-label') || ''} ${el.placeholder || ''}`
    return SENSITIVE_FIELD_RX.test(meta)
  }

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim()
  }

  function getControlLabel(el) {
    if (!el) return ''
    const aria = el.getAttribute?.('aria-label')
    if (aria) return cleanText(aria)
    if (el.labels?.[0]) return cleanText(el.labels[0].innerText)
    return cleanText(el.innerText || el.value || el.placeholder || el.title || el.name || el.id || el.tagName).slice(0, 90)
  }

  function getInteractiveControls() {
    const nodes = Array.from(
      document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"]')
    ).filter(el => !isInsideWidget(el) && el.getClientRects().length > 0)

    return nodes.slice(0, 80).map((el, idx) => {
      const sensitive = isSensitiveEl(el)
      const isSelect = el.tagName === 'SELECT'
      const isCheckbox = el.type === 'checkbox'
      let val = ''
      if (!sensitive) {
        if (isCheckbox) val = String(Boolean(el.checked))
        else if (isSelect) val = cleanText(el.options?.[el.selectedIndex]?.text || el.value)
        else if (['INPUT', 'TEXTAREA'].includes(el.tagName)) val = String(el.value || '').slice(0, 120)
      }
      return {
        control: idx + 1,
        tag: el.tagName.toLowerCase(),
        type: isSelect ? 'select' : (el.type || el.getAttribute('role') || 'button'),
        label: getControlLabel(el),
        value: sensitive ? '[REDACTED]' : val,
        disabled: Boolean(el.disabled)
      }
    })
  }

  function capturePageSnapshot() {
    const root = document.querySelector('main') || document.body
    const clone = root ? root.cloneNode(true) : null
    if (clone) {
      const widgetInClone = clone.querySelector?.(`#${HOST_ID}`)
      if (widgetInClone) widgetInClone.remove()
      for (const inp of clone.querySelectorAll?.('input[type="password"]') || []) {
        inp.value = ''
      }
    }
    const visible = cleanText(clone?.innerText || document.title).slice(0, 5000)
    return {
      title: document.title || location.hostname,
      urlHost: location.hostname,
      urlPath: location.pathname,
      visible,
      controls: getInteractiveControls(),
      scrollY: Math.round(window.scrollY || 0)
    }
  }

  function findControlIndex(el) {
    const nodes = Array.from(
      document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"]')
    ).filter(n => !isInsideWidget(n) && n.getClientRects().length > 0)
    const idx = nodes.indexOf(el)
    return idx >= 0 ? idx + 1 : 1
  }

  // --- QUILL Floating Shadow-DOM UI (Swiss blocky architectural theme) ---
  let shadowRoot = null

  function applyHostPosition(host) {
    if (!host) return
    if (customPos) {
      host.style.left = `${customPos.left}px`
      host.style.top = `${customPos.top}px`
      host.style.right = 'auto'
      host.style.bottom = 'auto'
    } else if (dockSide === 'left') {
      host.style.left = '20px'
      host.style.right = 'auto'
      host.style.bottom = '20px'
      host.style.top = 'auto'
    } else {
      host.style.right = '20px'
      host.style.left = 'auto'
      host.style.bottom = '20px'
      host.style.top = 'auto'
    }
    const wrap = shadowRoot?.querySelector('.wrap')
    if (wrap) {
      const alignLeft = customPos ? customPos.left < window.innerWidth / 2 : dockSide === 'left'
      wrap.style.alignItems = alignLeft ? 'flex-start' : 'flex-end'
    }
  }

  function ensureWidget() {
    if (document.getElementById(HOST_ID)) return
    const host = document.createElement('div')
    host.id = HOST_ID
    host.style.cssText =
      'position:fixed;bottom:20px;right:20px;z-index:2147483647;font-family:"Inter",-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;'
    shadowRoot = host.attachShadow({ mode: 'open' })
    shadowRoot.innerHTML = `
      <style>
        *{box-sizing:border-box}
        .wrap{display:flex;flex-direction:column;align-items:flex-end;gap:8px;-webkit-font-smoothing:antialiased}
        .err-strip{
          max-width:380px;display:flex;align-items:center;justify-content:space-between;gap:10px;
          background:#2A1215;color:#FDA4AF;border:1px solid rgba(244,63,94,.45);border-left:3px solid #F43F5E;
          border-radius:2px;padding:7px 10px;
          font:500 11px/1.35 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
          box-shadow:0 10px 24px rgba(14,16,21,.34);
        }
        .err-strip button{
          border:0;background:transparent;color:#FDA4AF;cursor:pointer;font:700 13px/1 monospace;padding:0 2px;
        }
        .bar{
          display:flex;align-items:center;gap:8px;padding:8px 10px;
          background:#0F1116;color:#FFFFFF;border-radius:2px;
          box-shadow:0 14px 36px rgba(14,16,21,.34);font-size:13px;
          border:1px solid rgba(255,255,255,.10);user-select:none;
        }
        .drag-handle{
          cursor:grab;color:#6E778B;font:700 12px/1 monospace;padding:4px 2px;letter-spacing:-2px;
        }
        .drag-handle:active{cursor:grabbing;color:#FFFFFF}
        .mark{
          width:23px;height:23px;border-radius:1px;background:#0038FF;color:#FFFFFF;
          display:flex;align-items:center;justify-content:center;
          font-weight:800;font-size:12.5px;letter-spacing:-0.04em;flex-shrink:0;
        }
        .dot{
          width:7px;height:7px;border-radius:50%;background:#F43F5E;
          box-shadow:0 0 0 3px rgba(244,63,94,.28);animation:pulse 1.5s infinite;flex-shrink:0;
        }
        .dot.paused{background:#F59E0B;animation:none;box-shadow:none}
        @keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
        .meta{display:flex;flex-direction:column;line-height:1.22;max-width:175px;padding-right:4px}
        .title{font-weight:600;font-size:12px;letter-spacing:-0.015em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#FFFFFF}
        .sub{font:500 9.5px/1.2 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0.06em;text-transform:uppercase;color:#9DA4B2;margin-top:2px}
        .bar button{
          border:1px solid rgba(255,255,255,.12);border-radius:2px;padding:6px 8px;
          font:600 10.5px/1 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
          letter-spacing:0.03em;text-transform:uppercase;cursor:pointer;
          background:#171A22;color:#FFFFFF;transition:background .15s ease,border-color .15s ease;
        }
        .bar button:hover{background:#242936;border-color:rgba(255,255,255,.22)}
        .bar button.why{background:#141B30;border-color:rgba(59,108,255,.55);color:#B4CBFF}
        .bar button.why:hover{background:#0038FF;border-color:#0038FF;color:#FFFFFF}
        .bar button.flip{padding:6px 7px;color:#9DA4B2}
        .bar button.stop{background:#E11D48;border-color:#E11D48;color:#FFFFFF}
        .bar button.stop:hover{background:#BE123C;border-color:#BE123C}
        .card{
          width:360px;background:#141B30;color:#FFFFFF;border-radius:2px;
          box-shadow:0 20px 48px rgba(14,16,21,.42);
          border:1px solid rgba(59,108,255,.38);
          border-top:3px solid #0038FF;
          padding:15px 16px;animation:slideUp .16s ease-out;
        }
        @keyframes slideUp{from{transform:translateY(8px);opacity:0}to{transform:translateY(0);opacity:1}}
        .card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
        .badge{
          font:600 10px/1 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
          letter-spacing:0.08em;text-transform:uppercase;padding:4px 7px;border-radius:1px;
          background:#0038FF;color:#FFFFFF;
        }
        .policy-tag{
          font:500 10px/1 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
          letter-spacing:0.06em;text-transform:uppercase;color:#9BB8FF;
          white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
        }
        .q{font-size:14px;font-weight:600;line-height:1.45;letter-spacing:-0.015em;margin:0 0 11px;color:#FFFFFF}
        textarea{
          width:100%;min-height:70px;border:1px solid rgba(255,255,255,.14);border-radius:2px;padding:9px 10px;
          background:#0F1116;color:#FFFFFF;
          font:13px/1.45 "Inter",-apple-system,BlinkMacSystemFont,Arial,sans-serif;resize:vertical;
          transition:border-color .15s ease;
        }
        textarea::placeholder{color:#7B8396}
        textarea:focus{outline:none;border-color:#0038FF}
        .row{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:10px}
        .btn{
          border:1px solid rgba(255,255,255,.14);background:#0F1116;color:#D4DBE8;border-radius:2px;
          padding:7px 10px;font:600 11px/1 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
          letter-spacing:0.03em;text-transform:uppercase;cursor:pointer;
          transition:background .15s ease,color .15s ease,border-color .15s ease;
        }
        .btn:hover{background:#1F2536;color:#FFFFFF;border-color:rgba(255,255,255,.26)}
        .btn.primary{background:#0038FF;color:#FFFFFF;border-color:#0038FF}
        .btn.primary:hover{background:#002AD1;border-color:#002AD1}
        .btn.mic.listening{background:#E11D48;color:#FFFFFF;border-color:#E11D48}
        .hint{
          font:500 10px/1.3 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
          letter-spacing:0.04em;text-transform:uppercase;color:#8E9BB8;margin-top:9px;
        }
      </style>
      <div class="wrap">
        <div id="alert-slot"></div>
        <div id="card-slot"></div>
        <div class="bar" id="bar">
          <span class="drag-handle" id="drag-handle" title="Drag to move">&#8942;&#8942;</span>
          <div class="mark">Q</div>
          <span class="dot" id="dot"></span>
          <div class="meta">
            <span class="title" id="task-title">QUILL</span>
            <span class="sub" id="stats">00 STEPS · 0/3 Q</span>
          </div>
          <button id="btn-why" class="why" title="Add a manual Why note to the last step">+ Why</button>
          <button id="btn-flip" class="flip" title="Flip corner (left/right)">&larr;</button>
          <button id="btn-pause" title="Pause or resume recording">Pause</button>
          <button id="btn-stop" class="stop" title="Stop and open review studio">Stop</button>
        </div>
      </div>
    `
    document.documentElement.appendChild(host)
    applyHostPosition(host)

    // Draggable handle with viewport clamping
    const handle = shadowRoot.getElementById('drag-handle')
    handle.addEventListener('pointerdown', ev => {
      ev.preventDefault()
      const rect = host.getBoundingClientRect()
      const offsetX = ev.clientX - rect.left
      const offsetY = ev.clientY - rect.top
      const onMove = moveEv => {
        const w = host.offsetWidth || 340
        const h = host.offsetHeight || 50
        const left = Math.max(8, Math.min(window.innerWidth - w - 8, moveEv.clientX - offsetX))
        const top = Math.max(8, Math.min(window.innerHeight - h - 8, moveEv.clientY - offsetY))
        customPos = { left: Math.round(left), top: Math.round(top) }
        applyHostPosition(host)
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    })

    shadowRoot.getElementById('btn-flip').addEventListener('click', () => {
      customPos = null
      dockSide = dockSide === 'right' ? 'left' : 'right'
      applyHostPosition(host)
      renderWidget()
    })

    shadowRoot.getElementById('btn-why').addEventListener('click', () => {
      if (!state.stepCount) {
        inlineNotice = 'Record at least 1 action before adding a + Why note.'
        renderWidget()
        setTimeout(() => {
          inlineNotice = ''
          renderWidget()
        }, 2800)
        return
      }
      activePrompt = null
      manualNoteOpen = !manualNoteOpen
      renderWidget()
    })

    shadowRoot.getElementById('btn-pause').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'QUILL_PAUSE_TOGGLE' }, res => {
        if (res?.state) {
          state = res.state
          renderWidget()
        }
      })
    })
    shadowRoot.getElementById('btn-stop').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'QUILL_STOP', openReview: true })
    })
  }

  function removeWidget() {
    stopVoice()
    const host = document.getElementById(HOST_ID)
    if (host) host.remove()
    shadowRoot = null
  }

  function stopVoice() {
    if (recognition) {
      try { recognition.stop() } catch {}
      recognition = null
    }
    isListening = false
  }

  function attachVoiceButton(micBtn, ansEl, SpeechRec) {
    if (!micBtn || !SpeechRec) return
    micBtn.addEventListener('click', () => {
      if (isListening) {
        stopVoice()
        micBtn.classList.remove('listening')
        micBtn.textContent = 'Mic'
        return
      }
      recognition = new SpeechRec()
      recognition.lang = 'en-US'
      recognition.interimResults = true
      recognition.onresult = ev => {
        const transcript = Array.from(ev.results).map(r => r[0].transcript).join(' ')
        ansEl.value = transcript
      }
      recognition.onend = () => {
        isListening = false
        micBtn.classList.remove('listening')
        micBtn.textContent = 'Mic'
      }
      isListening = true
      micBtn.classList.add('listening')
      micBtn.textContent = 'Listening'
      recognition.start()
    })
  }

  function renderWidget() {
    if (!state.recording) {
      removeWidget()
      return
    }
    ensureWidget()
    const dot = shadowRoot.getElementById('dot')
    const titleEl = shadowRoot.getElementById('task-title')
    const statsEl = shadowRoot.getElementById('stats')
    const pauseBtn = shadowRoot.getElementById('btn-pause')
    const flipBtn = shadowRoot.getElementById('btn-flip')

    const steps = String(state.stepCount || 0).padStart(2, '0')
    const tabTag = state.followChildTabs && state.trackedTabsCount > 1 ? ` · ${state.trackedTabsCount} TABS` : ''
    dot.className = state.paused ? 'dot paused' : 'dot'
    titleEl.textContent = state.taskTitle || 'QUILL Recording'
    statsEl.textContent = `${state.paused ? 'PAUSED · ' : ''}${steps} STEPS · ${state.questionsAsked}/${state.maxQuestions} Q${tabTag}`
    pauseBtn.textContent = state.paused ? 'Resume' : 'Pause'
    flipBtn.innerHTML = dockSide === 'right' ? '&larr;' : '&rarr;'

    // Live LLM error alert or brief inline notice
    const alertSlot = shadowRoot.getElementById('alert-slot')
    if (state.lastLlmError || inlineNotice) {
      const msg = inlineNotice || `LLM API error (${state.lastLlmError}) — check your key`
      alertSlot.innerHTML = `<div class="err-strip"><span></span><button id="btn-dismiss-err" title="Dismiss">&times;</button></div>`
      alertSlot.querySelector('span').textContent = msg
      alertSlot.querySelector('#btn-dismiss-err').addEventListener('click', () => {
        if (inlineNotice) {
          inlineNotice = ''
          renderWidget()
        } else {
          chrome.runtime.sendMessage({ type: 'QUILL_DISMISS_ERROR' }, res => {
            if (res?.state) state = res.state
            renderWidget()
          })
        }
      })
    } else {
      alertSlot.innerHTML = ''
    }

    const slot = shadowRoot.getElementById('card-slot')
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition

    // Manual +Why card
    if (manualNoteOpen && state.lastStep) {
      const stepPadded = String(state.lastStep.step).padStart(2, '0')
      slot.innerHTML = `
        <div class="card">
          <div class="card-head">
            <span class="badge">QUILL · + WHY · STEP ${stepPadded}</span>
            <span class="policy-tag">USER NOTE</span>
          </div>
          <div class="q"></div>
          <textarea id="ans" placeholder="1–2 sentences on the cue, exception, or rule that guided this step..."></textarea>
          <div class="row">
            <div style="display:flex;gap:6px">
              ${SpeechRec ? '<button class="btn mic" id="btn-mic">Mic</button>' : ''}
              <button class="btn" id="btn-cancel">Cancel</button>
            </div>
            <button class="btn primary" id="btn-save">Save &rarr;</button>
          </div>
          <div class="hint">Tagged user_initiated · Does not use your 0–3 interviewer budget</div>
        </div>
      `
      slot.querySelector('.q').textContent = `Why did "${state.lastStep.label || 'that action'}" matter on Step ${stepPadded}?`
      const ansEl = slot.querySelector('#ans')
      ansEl.focus()
      attachVoiceButton(slot.querySelector('#btn-mic'), ansEl, SpeechRec)

      slot.querySelector('#btn-cancel').addEventListener('click', () => {
        stopVoice()
        manualNoteOpen = false
        renderWidget()
      })
      slot.querySelector('#btn-save').addEventListener('click', () => {
        const text = ansEl.value.trim()
        if (!text) return ansEl.focus()
        stopVoice()
        const targetStep = state.lastStep.step
        manualNoteOpen = false
        renderWidget()
        chrome.runtime.sendMessage(
          { type: 'QUILL_ADD_MANUAL_NOTE', step: targetStep, rawAnswer: text },
          res => {
            if (res?.state) {
              state = res.state
              renderWidget()
            }
          }
        )
      })
      return
    }

    if (!activePrompt) {
      slot.innerHTML = ''
      return
    }

    const stepPadded = String(activePrompt.step).padStart(2, '0')
    slot.innerHTML = `
      <div class="card">
        <div class="card-head">
          <span class="badge">QUILL · Q${activePrompt.questionNumber}/${activePrompt.maxQuestions} · STEP ${stepPadded}</span>
          <span class="policy-tag">${activePrompt.policyId.replaceAll('_', ' ')}</span>
        </div>
        <div class="q"></div>
        <textarea id="ans" placeholder="1–2 sentences (e.g., which visible cue, exception, or rule governed this step)..."></textarea>
        <div class="row">
          <div style="display:flex;gap:6px">
            ${SpeechRec ? '<button class="btn mic" id="btn-mic">Mic</button>' : ''}
            <button class="btn" id="btn-snooze" title="Answer during post-recording review">At end</button>
            <button class="btn" id="btn-skip">Skip</button>
          </div>
          <button class="btn primary" id="btn-save">Save &rarr;</button>
        </div>
      </div>
    `
    slot.querySelector('.q').textContent = activePrompt.question
    const ansEl = slot.querySelector('#ans')
    ansEl.focus()
    attachVoiceButton(slot.querySelector('#btn-mic'), ansEl, SpeechRec)

    const submit = opts => {
      stopVoice()
      const payload = { type: 'QUILL_SUBMIT_ANSWER', step: activePrompt.step, ...opts }
      activePrompt = null
      renderWidget()
      chrome.runtime.sendMessage(payload, res => {
        if (res?.state) {
          state = res.state
          renderWidget()
        }
      })
    }

    slot.querySelector('#btn-save').addEventListener('click', () => {
      const text = ansEl.value.trim()
      if (!text) return ansEl.focus()
      submit({ rawAnswer: text })
    })
    slot.querySelector('#btn-snooze').addEventListener('click', () => submit({ snoozed: true }))
    slot.querySelector('#btn-skip').addEventListener('click', () => submit({ skipped: true }))
  }

  // --- Clean Pre/Post Interaction Listeners ---
  function recordInteraction(type, el, inputValue = '') {
    if (!state.recording || state.paused) return
    if (!el || isInsideWidget(el) || isSensitiveEl(el)) return

    const pre = capturePageSnapshot()
    const preScreenshotDataUrl = lastPreShot
    const action = {
      type,
      tag: el.tagName?.toLowerCase() || 'unknown',
      controlIndex: findControlIndex(el),
      controlType: el.tagName === 'SELECT' ? 'select' : (el.type || el.getAttribute?.('role') || 'button'),
      controlLabel: getControlLabel(el),
      inputValue: String(inputValue || '').slice(0, 200)
    }

    setTimeout(() => {
      const post = capturePageSnapshot()
      chrome.runtime.sendMessage(
        { type: 'QUILL_STEP', action, pre, post, preScreenshotDataUrl },
        res => {
          if (res?.state) state = res.state
          if (res?.livePrompt) {
            manualNoteOpen = false
            activePrompt = res.livePrompt
          }
          renderWidget()
          chrome.runtime.sendMessage({ type: 'QUILL_CAPTURE_PRE_SCREENSHOT' }, shotRes => {
            if (shotRes?.dataUrl) lastPreShot = shotRes.dataUrl
          })
        }
      )
    }, 180)
  }

  document.addEventListener(
    'click',
    e => {
      if (!state.recording || state.paused) return
      const target = e.target?.closest?.('button, a[href], [role="button"], [role="tab"], [role="menuitem"], input[type="submit"]')
      if (!target || isInsideWidget(target) || isSensitiveEl(target)) return
      recordInteraction('click', target, '')
    },
    true
  )

  document.addEventListener(
    'change',
    e => {
      if (!state.recording || state.paused) return
      const el = e.target
      if (!el || isInsideWidget(el) || isSensitiveEl(el)) return
      if (el.tagName === 'SELECT') {
        const label = cleanText(el.options?.[el.selectedIndex]?.text || el.value)
        recordInteraction('select', el, label)
      } else if (el.type === 'checkbox' || el.type === 'radio') {
        recordInteraction('checkbox', el, String(Boolean(el.checked)))
      } else if (['INPUT', 'TEXTAREA'].includes(el.tagName)) {
        recordInteraction('input', el, el.value)
      }
    },
    true
  )

  document.addEventListener(
    'submit',
    e => {
      if (!state.recording || state.paused) return
      const form = e.target
      if (!form || isInsideWidget(form)) return
      const submitBtn = form.querySelector('button[type="submit"], button:not([type]), input[type="submit"]') || form
      recordInteraction('submit', submitBtn, '')
    },
    true
  )

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'QUILL_SYNC_STATE') {
      state = msg.state || { recording: false }
      renderWidget()
      if (state.recording) {
        chrome.runtime.sendMessage({ type: 'QUILL_CAPTURE_PRE_SCREENSHOT' }, shotRes => {
          if (shotRes?.dataUrl) lastPreShot = shotRes.dataUrl
        })
      }
      sendResponse({ ok: true })
    } else if (msg.type === 'QUILL_STOPPED') {
      state = { recording: false }
      activePrompt = null
      manualNoteOpen = false
      inlineNotice = ''
      renderWidget()
      sendResponse({ ok: true })
    }
    return true
  })
})()
