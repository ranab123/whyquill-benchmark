/**
 * QUILL MV3 Background Service Worker.
 * Coordinates opted-in tab recording (plus optional linked child tabs), screenshots,
 * live multi-provider selective interviewing, manual +Why notes, live persistence to
 * IndexedDB, and opening the Review & Export Studio on Stop.
 */

import { saveSession } from './shared/db.js'
import {
  classifyStepOpportunity,
  createSelectorState,
  evaluateStepForInterview,
  testProviderConnection
} from './shared/observer-engine.js'
import { redactSensitiveText, sanitizeDecisionNote, slugifyTaskTitle } from './shared/privacy.js'

let activeSession = null
let selectorState = null
let activeTabIds = new Set()
let primaryTabId = null
let lastLlmError = null

async function getSettings() {
  const res = await chrome.storage.local.get({
    provider: 'anthropic',
    apiKey: '',
    model: 'claude-sonnet-4-5',
    defaultPolicy: 'hypothesis_discrimination',
    defaultMode: 'live',
    followChildTabs: false
  })
  return res
}

function makeSessionId() {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const rand = Math.random().toString(36).slice(2, 7)
  return `${ts}-${rand}`
}

async function captureTabScreenshot(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId)
    if (!tab || !tab.windowId) return null
    return await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
  } catch {
    return null
  }
}

async function injectWidgetIntoTab(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js']
  })
  await chrome.tabs.sendMessage(tabId, {
    type: 'QUILL_SYNC_STATE',
    state: publicRecordingState()
  })
}

async function broadcastToTrackedTabs(payload) {
  for (const tabId of Array.from(activeTabIds)) {
    try {
      await chrome.tabs.sendMessage(tabId, payload)
    } catch {
      // Tab may have navigated to a restricted page or closed
    }
  }
}

function publicRecordingState() {
  if (!activeSession) return { recording: false }
  const selectiveAsked = activeSession.interviews.filter(
    iv => iv.selected && !iv.deleted && iv.source !== 'user_initiated'
  ).length
  const manualNotes = activeSession.interviews.filter(
    iv => iv.selected && !iv.deleted && iv.source === 'user_initiated'
  ).length
  const lastEv = activeSession.events[activeSession.events.length - 1] || null
  return {
    recording: true,
    paused: Boolean(activeSession.paused),
    sessionId: activeSession.sessionId,
    taskTitle: activeSession.taskTitle,
    taskSlug: activeSession.taskSlug,
    policyId: activeSession.policyId,
    interviewMode: activeSession.interviewMode,
    followChildTabs: Boolean(activeSession.followChildTabs),
    trackedTabsCount: activeTabIds.size,
    stepCount: activeSession.events.length,
    lastStep: lastEv ? { step: lastEv.step, label: lastEv.action?.controlLabel || lastEv.action?.type } : null,
    questionsAsked: selectiveAsked,
    manualNotesCount: manualNotes,
    maxQuestions: 3,
    lastLlmError
  }
}

async function startRecording({
  tabId,
  taskTitle,
  taskSlug: explicitSlug,
  policyId,
  interviewMode,
  followChildTabs = false
}) {
  const settings = await getSettings()
  if (!String(settings.apiKey || '').trim()) {
    throw new Error('Add an API key (Claude, Gemini, OpenAI, or OpenRouter) before recording.')
  }
  if (activeSession) await stopRecording({ openReview: false })

  const cleanTitle = String(taskTitle || 'Untitled Knowledge Work').trim()
  const taskSlug = explicitSlug ? String(explicitSlug).trim() : slugifyTaskTitle(cleanTitle)
  const sessionId = makeSessionId()

  primaryTabId = tabId
  activeTabIds = new Set([tabId])
  lastLlmError = null
  activeSession = {
    sessionId,
    taskTitle: cleanTitle,
    taskSlug,
    outcome: null,
    policyId: policyId || 'hypothesis_discrimination',
    interviewMode: interviewMode || 'live',
    followChildTabs: Boolean(followChildTabs),
    createdAt: new Date().toISOString(),
    stoppedAt: null,
    paused: false,
    events: [],
    interviews: []
  }
  selectorState = createSelectorState({
    policyId: activeSession.policyId,
    taskTitle: activeSession.taskTitle
  })

  await saveSession(activeSession)
  await injectWidgetIntoTab(tabId)
  return publicRecordingState()
}

async function stopRecording({ openReview = true } = {}) {
  if (!activeSession) return { ok: true, sessionId: null }
  const finishedSession = activeSession
  const tabsToNotify = Array.from(activeTabIds)
  finishedSession.stoppedAt = new Date().toISOString()
  finishedSession.paused = false
  await saveSession(finishedSession)

  activeSession = null
  selectorState = null
  primaryTabId = null
  activeTabIds = new Set()
  lastLlmError = null

  for (const tabId of tabsToNotify) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'QUILL_STOPPED' })
    } catch {
      // Tab may already be closed
    }
  }

  if (openReview) {
    const reviewUrl = chrome.runtime.getURL(`review.html?session=${encodeURIComponent(finishedSession.sessionId)}`)
    await chrome.tabs.create({ url: reviewUrl })
  }
  return { ok: true, sessionId: finishedSession.sessionId }
}

async function handleCapturedStep(msg, sender) {
  if (!activeSession || activeSession.paused) return { ok: false, ignored: true }
  const senderTabId = sender?.tab?.id
  if (senderTabId && !activeTabIds.has(senderTabId)) {
    return { ok: false, ignored: true }
  }

  const stepNum = activeSession.events.length + 1
  const stepId = `step-${String(stepNum).padStart(3, '0')}`
  const targetTabId = senderTabId || primaryTabId
  const postShot = targetTabId ? await captureTabScreenshot(targetTabId) : null

  const cleanPre = {
    ...(msg.pre || {}),
    visible: redactSensitiveText(msg.pre?.visible || '').text,
    screenshotDataUrl: msg.preScreenshotDataUrl || null
  }
  const cleanPost = {
    ...(msg.post || {}),
    visible: redactSensitiveText(msg.post?.visible || '').text,
    screenshotDataUrl: postShot
  }
  const cleanAction = {
    ...(msg.action || {}),
    inputValue: redactSensitiveText(msg.action?.inputValue || '').text
  }

  const event = {
    step: stepNum,
    stepId,
    tabId: senderTabId || null,
    time: new Date().toISOString(),
    action: cleanAction,
    pre: cleanPre,
    post: cleanPost
  }
  activeSession.events.push(event)

  // Run causal, answer-blind selective observer on this step
  const settings = await getSettings()
  const decision = await evaluateStepForInterview(
    event,
    activeSession.events.slice(0, -1),
    selectorState,
    settings
  )

  if (decision.fallbackError) {
    lastLlmError = decision.fallbackError
  } else if (String(decision.mode || '').startsWith('live:')) {
    lastLlmError = null
  }

  let livePrompt = null
  if (decision.selected) {
    const interviewRec = {
      ...decision,
      source: 'selective_observer',
      askedLive: activeSession.interviewMode === 'live',
      snoozed: activeSession.interviewMode !== 'live',
      rawAnswer: '',
      decisionNote: '',
      answeredAt: null
    }
    activeSession.interviews.push(interviewRec)
    if (activeSession.interviewMode === 'live') {
      livePrompt = interviewRec
    }
  }

  await saveSession(activeSession)
  const state = publicRecordingState()
  if (activeTabIds.size > 1) {
    await broadcastToTrackedTabs({ type: 'QUILL_SYNC_STATE', state })
  }
  return {
    ok: true,
    state,
    livePrompt
  }
}

async function handleAnswerSubmitted({ step, rawAnswer, snoozed = false, skipped = false }) {
  if (!activeSession) return { ok: false }
  const iv = activeSession.interviews.find(r => r.step === step && !r.deleted)
  if (!iv) return { ok: false }
  if (snoozed) {
    iv.snoozed = true
  } else if (skipped) {
    iv.skipped = true
    iv.snoozed = false
  } else {
    const cleanRaw = redactSensitiveText(rawAnswer || '').text.trim()
    iv.rawAnswer = cleanRaw
    iv.decisionNote = sanitizeDecisionNote(cleanRaw, { maxWords: 40 })
    iv.snoozed = false
    iv.answeredAt = new Date().toISOString()
  }
  await saveSession(activeSession)
  const state = publicRecordingState()
  await broadcastToTrackedTabs({ type: 'QUILL_SYNC_STATE', state })
  return { ok: true, state }
}

async function handleManualNote({ step, rawAnswer }) {
  if (!activeSession) return { ok: false, error: 'No active recording.' }
  const cleanRaw = redactSensitiveText(rawAnswer || '').text.trim()
  if (!cleanRaw) return { ok: false, error: 'Empty note.' }

  const targetStep = step || activeSession.events[activeSession.events.length - 1]?.step
  const ev = activeSession.events.find(e => e.step === targetStep)
  if (!ev) return { ok: false, error: 'Record at least one step before adding a Why note.' }

  const opp = classifyStepOpportunity(ev)
  const note = sanitizeDecisionNote(cleanRaw, { maxWords: 40 })
  const existing = activeSession.interviews.find(r => r.step === ev.step && !r.deleted)
  if (existing) {
    existing.rawAnswer = cleanRaw
    existing.decisionNote = note
    existing.snoozed = false
    existing.answeredAt = new Date().toISOString()
  } else {
    activeSession.interviews.push({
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
      decisionNote: note,
      askedLive: true,
      snoozed: false,
      answeredAt: new Date().toISOString()
    })
  }
  await saveSession(activeSession)
  const state = publicRecordingState()
  await broadcastToTrackedTabs({ type: 'QUILL_SYNC_STATE', state })
  return { ok: true, state }
}

// Optionally follow child tabs opened directly from a tracked tab
chrome.tabs.onCreated.addListener(tab => {
  if (!activeSession || !activeSession.followChildTabs) return
  if (tab?.id && tab.openerTabId && activeTabIds.has(tab.openerTabId)) {
    activeTabIds.add(tab.id)
  }
})

chrome.tabs.onRemoved.addListener(tabId => {
  if (activeTabIds.has(tabId)) {
    activeTabIds.delete(tabId)
  }
})

// Re-inject floating bar seamlessly if any tracked tab navigates to a new URL
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!activeSession || !activeTabIds.has(tabId)) return
  if (changeInfo.status === 'complete') {
    try {
      await injectWidgetIntoTab(tabId)
    } catch {
      // Restricted chrome:// pages cannot be injected
    }
  }
})

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  ;(async () => {
    try {
      if (msg.type === 'QUILL_GET_STATE') {
        sendResponse(publicRecordingState())
        return
      }
      if (msg.type === 'QUILL_TEST_KEY') {
        const res = await testProviderConnection({
          provider: msg.provider,
          apiKey: msg.apiKey,
          model: msg.model
        })
        sendResponse(res)
        return
      }
      if (msg.type === 'QUILL_START') {
        const res = await startRecording(msg)
        sendResponse({ ok: true, state: res })
        return
      }
      if (msg.type === 'QUILL_PAUSE_TOGGLE') {
        if (activeSession) {
          activeSession.paused = !activeSession.paused
          await saveSession(activeSession)
        }
        const state = publicRecordingState()
        await broadcastToTrackedTabs({ type: 'QUILL_SYNC_STATE', state })
        sendResponse({ ok: true, state })
        return
      }
      if (msg.type === 'QUILL_DISMISS_ERROR') {
        lastLlmError = null
        const state = publicRecordingState()
        await broadcastToTrackedTabs({ type: 'QUILL_SYNC_STATE', state })
        sendResponse({ ok: true, state })
        return
      }
      if (msg.type === 'QUILL_STOP') {
        const res = await stopRecording({ openReview: msg.openReview !== false })
        sendResponse(res)
        return
      }
      if (msg.type === 'QUILL_CAPTURE_PRE_SCREENSHOT') {
        const targetTabId = sender?.tab?.id || primaryTabId
        const shot = targetTabId ? await captureTabScreenshot(targetTabId) : null
        sendResponse({ ok: true, dataUrl: shot })
        return
      }
      if (msg.type === 'QUILL_STEP') {
        const res = await handleCapturedStep(msg, sender)
        sendResponse(res)
        return
      }
      if (msg.type === 'QUILL_SUBMIT_ANSWER') {
        const res = await handleAnswerSubmitted(msg)
        sendResponse(res)
        return
      }
      if (msg.type === 'QUILL_ADD_MANUAL_NOTE') {
        const res = await handleManualNote(msg)
        sendResponse(res)
        return
      }
      if (msg.type === 'QUILL_OPEN_LIBRARY') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('review.html') })
        sendResponse({ ok: true })
        return
      }
      sendResponse({ ok: false, error: `Unknown message ${msg.type}` })
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) })
    }
  })()
  return true
})
