/**
 * Local-first IndexedDB storage for QUILL recorded sessions.
 * Organizes traces cleanly by `taskSlug` (folder-by-task) so large screenshots
 * and multi-step traces stay strictly on the user's machine.
 */

const DB_NAME = 'quill_recorder_v1'
const DB_VERSION = 1
const STORE_SESSIONS = 'sessions'

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        const store = db.createObjectStore(STORE_SESSIONS, { keyPath: 'sessionId' })
        store.createIndex('taskSlug', 'taskSlug', { unique: false })
        store.createIndex('createdAt', 'createdAt', { unique: false })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function saveSession(session) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite')
    tx.objectStore(STORE_SESSIONS).put(session)
    tx.oncomplete = () => { db.close(); resolve(session) }
    tx.onerror = () => { db.close(); reject(tx.error) }
  })
}

export async function getSession(sessionId) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readonly')
    const req = tx.objectStore(STORE_SESSIONS).get(sessionId)
    req.onsuccess = () => { db.close(); resolve(req.result || null) }
    req.onerror = () => { db.close(); reject(req.error) }
  })
}

export async function listSessions() {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readonly')
    const req = tx.objectStore(STORE_SESSIONS).getAll()
    req.onsuccess = () => {
      db.close()
      const rows = (req.result || []).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      resolve(rows)
    }
    req.onerror = () => { db.close(); reject(req.error) }
  })
}

export async function deleteSession(sessionId) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite')
    tx.objectStore(STORE_SESSIONS).delete(sessionId)
    tx.oncomplete = () => { db.close(); resolve(true) }
    tx.onerror = () => { db.close(); reject(tx.error) }
  })
}

/**
 * Pure helper to estimate local storage footprint (total + screenshots) across sessions.
 */
export function estimateStorageStats(sessions = []) {
  let totalBytes = 0
  let screenshotBytes = 0
  let screenshotCount = 0
  for (const s of sessions) {
    const jsonLen = JSON.stringify(s || {}).length
    totalBytes += jsonLen
    for (const ev of s?.events || []) {
      for (const side of [ev?.pre, ev?.post]) {
        if (!side) continue
        if (side.screenshotDataUrl) {
          screenshotBytes += side.screenshotDataUrl.length
          screenshotCount += 1
        }
        if (side.redactedScreenshotDataUrl) {
          screenshotBytes += side.redactedScreenshotDataUrl.length
        }
      }
    }
  }
  const formatMB = bytes => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`)
  return {
    traceCount: sessions.length,
    totalBytes,
    screenshotBytes,
    screenshotCount,
    totalLabel: formatMB(totalBytes),
    screenshotLabel: formatMB(screenshotBytes)
  }
}

/**
 * Removes embedded screenshot data URLs from a session in-place while preserving
 * all DOM text, action logs, and interview notes.
 */
export function stripSessionScreenshots(session) {
  let removed = 0
  for (const ev of session?.events || []) {
    for (const side of [ev?.pre, ev?.post]) {
      if (!side) continue
      if (side.screenshotDataUrl) {
        side.screenshotDataUrl = null
        removed += 1
      }
      if (side.redactedScreenshotDataUrl) {
        side.redactedScreenshotDataUrl = null
      }
      if (side.redactions) {
        side.redactions = []
      }
    }
  }
  return removed
}
