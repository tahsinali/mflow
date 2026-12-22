import { auth } from '../firebase'

// Runtime detection (not build-time import.meta.env.PROD, which is unreliable under rolldown-vite):
// served from localhost → talk to the local backend; anywhere else (e.g. mflow.web.app) → same-origin
// '' so calls hit `/api/**`, which Firebase Hosting rewrites to Cloud Run. VITE_API_URL overrides.
const isLocalhost = typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
export const BASE_URL = import.meta.env.VITE_API_URL || (isLocalhost ? 'http://localhost:4000' : '')

// Some endpoints (the bank-statement AI parse) legitimately run 60–120s. The same-origin '/api/**'
// path is proxied by Firebase Hosting, which hard-caps a rewrite at 60s and cuts the browser off
// even though Cloud Run finishes at ~69s (→ a spurious "Could not save"). Calling Cloud Run directly
// bypasses that cap (Cloud Run's own timeout is 300s; the service allows public calls and its CORS
// already permits this origin). Only slow endpoints should use this base — keep the rest same-origin.
export const LONG_BASE_URL = import.meta.env.VITE_LONG_API_URL ||
  (isLocalhost ? 'http://localhost:4000' : 'https://mflow-api-a6h3stkuaq-el.a.run.app')

// The CA's view-only login (auditor). The backend refuses its writes regardless; this stops them
// before they leave, so a button a screen forgot to hide says "view-only" instead of failing oddly.
// Mirrors READ_ONLY_WRITES in backend/src/middleware/auth.ts.
let readOnlySession = false
export function setReadOnlySession(on: boolean) { readOnlySession = on }
const READ_ONLY_WRITES = [/^\/users\/me\/password$/, /^\/notifications\/[^/]+\/(acknowledge|dismiss)$/, /^\/credit-notes\/export$/]
function guardWrite(path: string) {
  if (readOnlySession && !READ_ONLY_WRITES.some(r => r.test(path.split('?')[0]))) {
    throw new Error(JSON.stringify({ error: 'read_only' }))
  }
}

async function getToken(): Promise<string> {
  const user = auth.currentUser
  if (!user) throw new Error('Not authenticated')
  return user.getIdToken()
}

export async function apiGet<T>(path: string): Promise<T> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store', // API data is live (e.g. /tasks/availability) — never serve a stale cached GET
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiGetBlob(path: string): Promise<Blob> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!res.ok) throw new Error(await res.text())
  return res.blob()
}

// Unauthenticated POST — for the public auth endpoints (login code + PIN sign-in), which run BEFORE
// any Firebase session exists, so they must NOT try to attach a Bearer token.
export async function apiPostPublic<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiPost<T>(path: string, body?: unknown): Promise<T> {
  guardWrite(path)
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

// Like apiPost but targets Cloud Run directly (see LONG_BASE_URL) so the request isn't killed by
// Firebase Hosting's 60s rewrite cap. Use only for endpoints that can run longer than that.
export async function apiPostLong<T>(path: string, body?: unknown): Promise<T> {
  guardWrite(path)
  const token = await getToken()
  let res: Response
  try {
    res = await fetch(`${LONG_BASE_URL}/api${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    // fetch() rejects only on network failure / the browser aborting a very long request — surface a
    // code the UI can map to a "took too long" message instead of the opaque "Failed to fetch".
    throw new Error(JSON.stringify({ error: 'request_timeout' }))
  }
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  guardWrite(path)
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiPut<T>(path: string, body?: unknown): Promise<T> {
  guardWrite(path)
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiDelete<T>(path: string): Promise<T> {
  guardWrite(path)
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

// The api* helpers throw Error(responseBody); the backend sends opaque codes like {"error":"forbidden"}.
// Turn that into a short operator-facing sentence so save failures aren't swallowed into silence.
const ERR_MESSAGES: Record<string, string> = {
  read_only: 'This login is view-only — it can see and export, but not change anything.',
  own_attendance: 'Your own attendance — someone else has to review it. Only the plant manager can sign off their own days.',
  forbidden: "You don't have permission to do this for this job — check you're logged in with the right role.",
  invalid_value: 'Enter a weight greater than 0.',
  job_not_found: 'This job could not be found — try reloading.',
  not_found: 'This job could not be found — try reloading.',
  // production-run correction
  bad_day: 'Pick a valid date.',
  already_corrected: 'This entry was already corrected — reload to see the current version.',
  not_a_production_run: 'This entry cannot be corrected here.',
  variety_mismatch: 'That grain lot does not match this variety.',
  grain_lot_not_grain: 'That lot is not a grain lot.',
  invalid_grain_used: 'Enter grain used greater than 0.',
  invalid_flour_kg: 'Enter flour out greater than 0.',
  invalid_choker_kg: 'Choker cannot be negative.',
  grain_insufficient: 'Not enough grain remaining in that lot for this correction.',
  runs_read_failed: 'Could not load entries — reload and try again.',
  not_found_or_locked: 'This item was already completed or removed — reload to see the latest.',
  // produce-remainder
  job_not_completed: "Can't make a remainder yet — this job isn't finished (still in production or on QC hold). Release/finish it first.",
  no_shortfall: 'This job has no shortfall — there is nothing to produce.',
  remainder_exists: 'A remainder job was already created for this job.',
  produce_remainder_failed: 'Could not create the remainder job — please try again. If it keeps failing, tell the office.',
  // compliance verify queue
  already_decided: 'Someone else already verified this — no action needed.',
  cannot_verify_own_work: "You can't verify your own work — ask another supervisor to sign off.",
  fail_reason_required: 'Enter a reason before failing this — the worker needs to know what to fix.',
  // bank-statement AI parse
  ai_unavailable: 'AI reading is temporarily unavailable — the office needs to top up the AI service (API credits/limit). Retrying will not help until that is done.',
  statement_too_large: 'This statement has too many transactions to read in one go — split it into shorter date ranges and upload each separately.',
  statement_parse_failed: "Couldn't read this statement — check it's a normal bank PDF or CSV and try again.",
  parse_expired: 'This upload has expired — please re-upload the file to save it.',
  request_timeout: 'This took too long and was cut off — try again; if it keeps happening the statement may be too large, so split it into shorter date ranges.',
  // self-service password change
  wrong_password: 'That is not your current password — check it and try again.',
  weak_password: 'Your new password must be at least 6 characters.',
  password_unchanged: 'Your new password must be different from your current one.',
  password_check_unavailable: 'Password changes are temporarily unavailable — tell the office. Your password has not been changed.',
  password_update_failed: 'Could not change your password — please try again. If it keeps failing, tell the office.',
  // login code + PIN
  invalid_credentials: 'That login code or PIN is not right — check them and try again.',
  too_many_attempts: 'Too many wrong tries — this code is locked for 15 minutes. Use email sign-in, or ask the office to reset your PIN.',
  invalid_pin: 'Your PIN must be 4 to 8 digits.',
  invalid_login_code: 'A login code must be exactly 4 digits.',
  login_code_taken: 'That login code is already used by someone else — pick another.',
  pin_update_failed: 'Could not save the PIN — please try again.',
  login_code_update_failed: 'Could not save the login code — please try again.',
  code_login_failed: 'Sign-in is temporarily unavailable — try email sign-in, or tell the office.',
  // attendance — a punch is never refused for *where* someone is, so these cover only genuine
  // failures (bad request, server down). The message must never imply the worker did something wrong.
  invalid_type: 'Could not record that punch — reload the page and try again.',
  punch_failed: 'Could not save your punch — try again. If it keeps failing, tell your supervisor and they can mark you in.',
  attendance_load_failed: 'Could not load attendance — reload the page.',
  // Fallbacks only — PunchPage renders these two itself with the actual distance, which is far
  // more use to a worker than a generic sentence.
  outside_fence: 'You are too far from the mill to punch. Come to the gate, or ask your supervisor to mark you in.',
  location_required: 'Your location is needed to punch. Turn on location for this site, or ask your supervisor to mark you in.',
  invalid_action: 'That action is not valid — reload and try again.',
  correction_required: 'Enter the actual punch in or punch out time before saving the correction.',
  out_before_in: 'The punch-out time must be after the punch-in time.',
  unknown_worker: 'That worker could not be found — they may not have an MFlow account yet.',
  mark_failed: 'Could not save that attendance entry — please try again.',
  resolve_failed: 'Could not save your decision — please try again.',
}

// Shared by apiErrorMessage and callers that need to branch on the code itself (e.g. treating a
// 409 as an expected outcome, not a failure) rather than just displaying the mapped sentence.
export function apiErrorCode(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  try { const parsed = JSON.parse(raw); return parsed?.error ?? raw } catch { return raw }
}
export function apiErrorMessage(e: unknown): string {
  return ERR_MESSAGES[apiErrorCode(e)] ?? 'Could not save — please try again. If it keeps failing, tell the office.'
}

// Full parsed error body (not just the `error` code) — for endpoints whose 4xx response carries extra
// detail a caller wants to surface (e.g. production-run correction's `correction_collision`, which
// carries `drawnKg`/`requested` alongside the code).
export function apiErrorDetail(e: unknown): Record<string, unknown> {
  const raw = e instanceof Error ? e.message : String(e)
  try { return JSON.parse(raw) } catch { return { error: raw } }
}

// Fetch an authenticated binary endpoint and SAVE it, honouring the filename the server put in
// Content-Disposition. Preferred over apiDownload for a report the reader keeps or forwards: a blob
// opened in a tab is named after a random UUID once saved.
export async function apiDownloadFile(path: string, fallbackName: string): Promise<void> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(await res.text())
  const cd = res.headers.get('Content-Disposition') ?? ''
  const name = /filename="?([^"]+)"?/.exec(cd)?.[1] || fallbackName
  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

// POST variant of apiDownloadFile, for a download that carries a body (e.g. the credit-note export's selected
// ids). Throws Error(responseBody) on a non-2xx like the other helpers, so callers can apiErrorCode() it.
export async function apiPostDownloadFile(path: string, body: unknown, fallbackName: string): Promise<void> {
  guardWrite(path)
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(await res.text())
  const cd = res.headers.get('Content-Disposition') ?? ''
  const name = /filename="?([^"]+)"?/.exec(cd)?.[1] || fallbackName
  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

// Fetch an authenticated binary endpoint (e.g. a generated PDF) and open it in a new tab.
export async function apiDownload(path: string): Promise<void> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(await res.text())
  const url = URL.createObjectURL(await res.blob())
  window.open(url, '_blank')
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}
