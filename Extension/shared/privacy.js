/**
 * Privacy, redaction, slugification, and note-sanitization utilities for QUILL.
 * Shared across content capture, background interviewing, and trace export.
 */

export const SENSITIVE_FIELD_REGEX =
  /pass(word|code|phrase)|secret|token|api[-_]?key|auth|ssn|social[-_]?sec|credit|card[-_]?num|cvv|cvc|iban|routing|bank[-_]?acct|pin\b/i

export const SENSITIVE_AUTOCOMPLETE_REGEX =
  /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-name/i

const SECRET_VALUE_PATTERNS = [
  { name: 'openai_or_openrouter_key', rx: /\bsk-(?:or-v1-|proj-)?[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { name: 'tinker_or_generic_key', rx: /\b(?:tml|ghp|gho|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{14,}\b/g, replacement: '[REDACTED_TOKEN]' },
  { name: 'bearer_token', rx: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { name: 'ssn', rx: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: '[REDACTED_SSN]' },
  { name: 'credit_card', rx: /\b(?:\d[ -]*?){13,16}\b/g, replacement: '[REDACTED_CARD]' }
]

/**
 * Converts a human task title into a safe, clean folder slug.
 * e.g. "Weekly Vendor Quote Review (Q2)" -> "weekly-vendor-quote-review-q2"
 */
export function slugifyTaskTitle(title) {
  const cleaned = String(title || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned || 'untitled-task'
}

/**
 * Checks whether an input element metadata object represents a sensitive/secret field
 * whose value must NEVER be recorded or transmitted.
 */
export function isSensitiveFieldMeta({ type = '', name = '', id = '', label = '', autocomplete = '' } = {}) {
  const t = String(type || '').toLowerCase()
  if (t === 'password') return true
  if (SENSITIVE_AUTOCOMPLETE_REGEX.test(String(autocomplete || ''))) return true
  const combined = `${name} ${id} ${label}`
  return SENSITIVE_FIELD_REGEX.test(combined)
}

/**
 * Redacts common secrets, API keys, bearer tokens, SSNs, and card numbers from text.
 */
export function redactSensitiveText(text) {
  let out = String(text ?? '')
  const redactions = []
  for (const { name, rx, replacement } of SECRET_VALUE_PATTERNS) {
    rx.lastIndex = 0
    if (rx.test(out)) {
      rx.lastIndex = 0
      out = out.replace(rx, replacement)
      redactions.push(name)
    }
  }
  return { text: out, redactions }
}

export function countWords(text) {
  const s = String(text || '').trim()
  return s ? s.split(/\s+/).length : 0
}

/**
 * Cleans and bounds an elicited explanation into a concise pre-action decision note
 * (<= maxWords, preferring clean sentence-boundary truncation).
 */
export function sanitizeDecisionNote(note, { maxWords = 40 } = {}) {
  let { text } = redactSensitiveText(String(note || '').replace(/\s+/g, ' ').trim())
  if (!text) return ''

  if (countWords(text) > maxWords) {
    const words = text.split(/\s+/).slice(0, maxWords)
    const slice = words.join(' ')
    const lastEnd = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'))
    const sentence = lastEnd !== -1 ? slice.slice(0, lastEnd + 1).trim() : ''
    if (sentence && countWords(sentence) >= 8) {
      text = sentence
    } else {
      text = slice.replace(/[,;:\-]+$/, '').trim()
      if (!/[.!?]$/.test(text)) text += '.'
    }
  }
  return text
}

/**
 * Audits an exported JSONL string to verify zero leaked secret tokens or raw password values.
 */
export function auditExportForSecrets(rawText) {
  const issues = []
  const text = String(rawText || '')
  for (const { name, rx } of SECRET_VALUE_PATTERNS) {
    rx.lastIndex = 0
    if (rx.test(text)) {
      issues.push(`Potential sensitive secret pattern (${name}) found in export`)
    }
    rx.lastIndex = 0
  }
  return { ok: issues.length === 0, issues }
}
