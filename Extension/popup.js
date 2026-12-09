import { listSessions } from './shared/db.js'
import { PROVIDER_CONFIGS } from './shared/observer-engine.js'
import { slugifyTaskTitle } from './shared/privacy.js'

const $ = id => document.getElementById(id)

let existingTasks = new Map() // taskSlug -> { taskTitle, taskSlug, count }
let lastProvider = 'anthropic'

function setMsg(text, isOk = false) {
  const el = $('msg')
  el.textContent = text || ''
  el.className = isOk ? 'msg ok' : 'msg'
}

function updateProviderFields(provider, { forceDefaultModel = false } = {}) {
  const cfg = PROVIDER_CONFIGS[provider] || PROVIDER_CONFIGS.anthropic
  const prevCfg = PROVIDER_CONFIGS[lastProvider] || PROVIDER_CONFIGS.anthropic
  const modelEl = $('model')
  const curModel = modelEl.value.trim()
  if (forceDefaultModel || !curModel || curModel === prevCfg.defaultModel) {
    modelEl.value = cfg.defaultModel
  }
  modelEl.placeholder = cfg.defaultModel
  $('api-key').placeholder = cfg.keyPlaceholder
  lastProvider = cfg.id
}

function updateKeyFlag() {
  const key = $('api-key').value.trim()
  const prov = PROVIDER_CONFIGS[$('provider').value] || PROVIDER_CONFIGS.anthropic
  const flag = $('key-flag')
  const panel = $('key-panel')
  if (key) {
    flag.textContent = prov.id
    flag.className = 'key-flag saved'
    panel.classList.remove('missing')
  } else {
    flag.textContent = 'REQUIRED'
    flag.className = 'key-flag'
    panel.classList.add('missing')
  }
}

async function persistSettings() {
  const provider = $('provider').value
  const cfg = PROVIDER_CONFIGS[provider] || PROVIDER_CONFIGS.anthropic
  const model = $('model').value.trim() || cfg.defaultModel
  const apiKey = $('api-key').value.trim()
  await chrome.storage.local.set({ provider, apiKey, model })
  updateKeyFlag()
  return { provider, apiKey, model }
}

async function populateExistingTasks() {
  existingTasks = new Map()
  try {
    const sessions = await listSessions()
    for (const s of sessions) {
      const slug = s.taskSlug || slugifyTaskTitle(s.taskTitle)
      if (!existingTasks.has(slug)) {
        existingTasks.set(slug, { taskTitle: s.taskTitle || slug, taskSlug: slug, count: 0 })
      }
      existingTasks.get(slug).count += 1
    }
  } catch {
    // IndexedDB unavailable in non-extension contexts
  }

  const sel = $('task-select')
  sel.innerHTML = '<option value="__new__">Create new task</option>'
  for (const task of existingTasks.values()) {
    const opt = document.createElement('option')
    opt.value = task.taskSlug
    opt.textContent = `${task.taskTitle} (${task.count})`
    sel.appendChild(opt)
  }
  updateTaskControls()
}

function updateTaskControls() {
  const isNew = $('task-select').value === '__new__'
  $('task-title').hidden = !isNew
}

function renderState(st) {
  const active = Boolean(st?.recording)
  $('active-panel').hidden = !active
  $('setup-panel').hidden = active
  if (active) {
    const steps = String(st.stepCount || 0).padStart(2, '0')
    $('active-title').textContent = st.taskTitle
    $('active-meta').textContent = `${steps} STEPS · ${st.questionsAsked}/${st.maxQuestions} Q`
    $('rec-status-label').textContent = st.paused ? 'PAUSED' : 'RECORDING'
    $('rec-dot').classList.toggle('paused', Boolean(st.paused))
    $('btn-pause').textContent = st.paused ? 'Resume' : 'Pause'
  }
}

async function init() {
  const settings = await chrome.storage.local.get({
    provider: 'anthropic',
    apiKey: '',
    model: 'claude-sonnet-4-5',
    defaultPolicy: 'hypothesis_discrimination',
    defaultMode: 'live',
    followChildTabs: false
  })
  const provider = PROVIDER_CONFIGS[settings.provider] ? settings.provider : 'anthropic'
  lastProvider = provider
  $('provider').value = provider
  $('api-key').value = settings.apiKey || ''
  $('model').value = settings.model || PROVIDER_CONFIGS[provider].defaultModel
  updateProviderFields(provider)
  updateKeyFlag()

  // Keep API key drawer collapsed and out of the way by default
  $('key-panel').open = false

  $('policy-id').value = settings.defaultPolicy
  $('interview-mode').value = settings.defaultMode === 'replay' ? 'replay' : 'live'
  $('follow-child-tabs').checked = Boolean(settings.followChildTabs)

  await populateExistingTasks()
  const st = await chrome.runtime.sendMessage({ type: 'QUILL_GET_STATE' })
  renderState(st)
}

$('task-select').addEventListener('change', updateTaskControls)
$('interview-mode').addEventListener('change', () => {
  chrome.storage.local.set({ defaultMode: $('interview-mode').value })
})
$('policy-id').addEventListener('change', () => {
  chrome.storage.local.set({ defaultPolicy: $('policy-id').value })
})
$('follow-child-tabs').addEventListener('change', () => {
  chrome.storage.local.set({ followChildTabs: $('follow-child-tabs').checked })
})
$('provider').addEventListener('change', () => {
  updateProviderFields($('provider').value)
  $('key-test-msg').textContent = ''
  persistSettings()
})
$('model').addEventListener('change', () => {
  $('key-test-msg').textContent = ''
  persistSettings()
})
$('api-key').addEventListener('input', () => {
  $('key-test-msg').textContent = ''
  persistSettings()
})

$('btn-start').addEventListener('click', async () => {
  setMsg('')
  const { apiKey } = await persistSettings()
  if (!apiKey) {
    $('key-panel').open = true
    $('api-key').focus()
    setMsg('Add an API key to start recording.')
    return
  }

  const selected = $('task-select').value
  let taskTitle
  let taskSlug = null
  if (selected === '__new__') {
    taskTitle = $('task-title').value.trim()
    if (!taskTitle) {
      $('task-title').focus()
      setMsg('Enter a task title or select an existing task.')
      return
    }
  } else {
    const existing = existingTasks.get(selected)
    taskTitle = existing?.taskTitle || selected
    taskSlug = selected
  }

  const policyId = $('policy-id').value
  const interviewMode = $('interview-mode').value
  const followChildTabs = $('follow-child-tabs').checked
  await chrome.storage.local.set({ defaultPolicy: policyId, defaultMode: interviewMode, followChildTabs })

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id || /^chrome(|-extension):\/\//.test(tab.url || '')) {
    setMsg('Open a normal website tab (http/https) first.')
    return
  }

  const res = await chrome.runtime.sendMessage({
    type: 'QUILL_START',
    tabId: tab.id,
    taskTitle,
    taskSlug,
    policyId,
    interviewMode,
    followChildTabs
  })
  if (!res?.ok) {
    setMsg(res?.error || 'Failed to start recording')
    return
  }
  renderState(res.state)
  window.close()
})

$('btn-pause').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'QUILL_PAUSE_TOGGLE' })
  if (res?.state) renderState(res.state)
})

$('btn-stop').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'QUILL_STOP', openReview: true })
  window.close()
})

$('btn-test-key').addEventListener('click', async () => {
  const { provider, apiKey, model } = await persistSettings()
  const out = $('key-test-msg')
  if (!apiKey) {
    out.className = 'key-test-msg'
    out.textContent = 'Paste an API key first.'
    return
  }
  const btn = $('btn-test-key')
  btn.disabled = true
  btn.textContent = 'Testing...'
  out.className = 'key-test-msg'
  out.textContent = ''
  try {
    const res = await chrome.runtime.sendMessage({ type: 'QUILL_TEST_KEY', provider, apiKey, model })
    if (res?.ok) {
      out.className = 'key-test-msg ok'
      out.textContent = `Connected (${res.model} · ${res.latencyMs}ms)`
    } else {
      out.className = 'key-test-msg'
      out.textContent = res?.error || 'Connection failed'
    }
  } catch (err) {
    out.className = 'key-test-msg'
    out.textContent = err?.message || 'Test failed'
  } finally {
    btn.disabled = false
    btn.textContent = 'Test Key'
  }
})

$('btn-save-settings').addEventListener('click', async () => {
  const { apiKey } = await persistSettings()
  if (!apiKey) {
    setMsg('Paste an API key first.')
    return
  }
  $('key-panel').open = false
  setMsg('API key saved.', true)
})

$('btn-library').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'QUILL_OPEN_LIBRARY' })
  window.close()
})

init()
