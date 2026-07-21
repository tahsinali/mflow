// Spoken announcements for live alarms. Uses the browser's built-in SpeechSynthesis today; a cloud-TTS
// backend (nicer / Indian-accent voice, or a specific speaker device) can slot in behind speak()
// later without any caller changes. Audio plays to the machine's DEFAULT output device — set the
// Bluetooth speaker as default on the floor screen and spoken alarms come out of it.

export function speechSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
}

// Speak one line. Queues natively if something is already speaking, so back-to-back alarms don't clip.
export function speak(text: string) {
  if (!speechSupported() || !text.trim()) return
  const u = new SpeechSynthesisUtterance(text)
  u.lang = 'en-IN'
  u.rate = 1
  u.pitch = 1
  u.volume = 1
  window.speechSynthesis.speak(u)
}

// Drop anything queued/speaking (e.g. when the operator turns announcements off).
export function cancelSpeech() {
  if (speechSupported()) window.speechSynthesis.cancel()
}

// How one alarm is turned into a spoken line. Shared by the live announcer and the Test button so a
// test sounds exactly like the real thing.
export function flagUtterance(severity: string, message: string): string {
  return `${severity === 'critical' ? 'Attention. ' : ''}${message}`
}

// The alarm types an operator can choose to have read aloud. `defaultOn` are the high-value,
// someone-needs-to-act-now ones pre-ticked for a fresh floor screen. Unknown/never-listed types fall
// back to a title-cased label in the picker.
export const KNOWN_FLAG_TYPES: { type: string; label: string; defaultOn?: boolean }[] = [
  { type: 'help_request', label: 'Help requests', defaultOn: true },
  { type: 'qc_hold', label: 'QC holds', defaultOn: true },
  { type: 'compliance_fail', label: 'Compliance fails', defaultOn: true },
  // A worker declaring "stop work" (spill, pest, breakdown) — the single most urgent signal this
  // feature produces. Must be defaultOn: it is not safe to require an operator to find it in the picker.
  { type: 'compliance_incident', label: 'Compliance incidents', defaultOn: true },
  { type: 'dispatch_overdue', label: 'Dispatch overdue', defaultOn: true },
  // Received lot sitting uninspected — blocks production and food-safety sign-off. Default-on so the
  // QM (and managers, once it's overdue) hear it without hunting through the picker.
  { type: 'grain_inspection_pending', label: 'Incoming inspection pending', defaultOn: true },
  { type: 'negative_stock', label: 'Negative stock', defaultOn: true },
  { type: 'production_shortfall', label: 'Production shortfall' },
  { type: 'compliance_unverified', label: 'Compliance sign-off overdue' },
  { type: 'compliance_repeat_fail', label: 'Compliance repeat failure' },
  { type: 'po_uncoverable', label: 'PO can’t be filled from stock' },
  { type: 'fg_dispatch_no_stock', label: 'Dispatch — no stock' },
  { type: 'low_stock', label: 'Low stock' },
  { type: 'rush_po', label: 'Rush PO' },
  { type: 'idle_job', label: 'Idle job' },
  { type: 'task_blocked', label: 'Task blocked' },
  { type: 'stone_mill', label: 'Stone-mill check' },
  { type: 'stock_discrepancy', label: 'Stock discrepancy' },
  { type: 'completion_variance', label: 'Completion variance' },
  { type: 'carton_reconcile_mismatch', label: 'Carton mismatch' },
  { type: 'traceability_gap', label: 'Traceability gap' },
  { type: 'packing_leftover', label: 'Packing leftover' },
  { type: 'watchtower_stale', label: 'Watch Tower stale' },
  { type: 'qc_not_tested_digest', label: 'QC not tested' },
  { type: 'new_sku', label: 'New SKU' },
  { type: 'needs_bom', label: 'Needs BOM' },
  { type: 'needs_material_key', label: 'Needs material key' },
  { type: 'needs_product_config', label: 'Needs product config' },
  { type: 'untrusted_po_date', label: 'Untrusted PO date' },
]

export const titleCaseType = (t: string) => t.replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase())

// ── per-machine persistence (a floor screen's choices belong to that screen) ───────────────────────
const ENABLED_KEY = 'flags.announce.enabled'
const TYPES_KEY = 'flags.announce.types'

const defaultTypes = () => KNOWN_FLAG_TYPES.filter(t => t.defaultOn).map(t => t.type)

export function loadEnabled(): boolean {
  try { return localStorage.getItem(ENABLED_KEY) === '1' } catch { return false }
}
export function saveEnabled(on: boolean) {
  try { localStorage.setItem(ENABLED_KEY, on ? '1' : '0') } catch { /* ignore */ }
}

export function loadSpokenTypes(): string[] {
  try {
    const raw = localStorage.getItem(TYPES_KEY)
    if (!raw) return defaultTypes()
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : defaultTypes()
  } catch { return defaultTypes() }
}
export function saveSpokenTypes(types: string[]) {
  try { localStorage.setItem(TYPES_KEY, JSON.stringify(types)) } catch { /* ignore */ }
}
