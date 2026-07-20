import { auth } from '../firebase'

// Runtime detection (not build-time import.meta.env.PROD, which is unreliable under rolldown-vite):
// served from localhost → talk to the local backend; anywhere else (e.g. mflow.web.app) → same-origin
// '' so calls hit `/api/**`, which Firebase Hosting rewrites to Cloud Run. VITE_API_URL overrides.
const isLocalhost = typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
export const BASE_URL = import.meta.env.VITE_API_URL || (isLocalhost ? 'http://localhost:4000' : '')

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

export async function apiPost<T>(path: string, body?: unknown): Promise<T> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiPatch<T>(path: string, body?: unknown): Promise<T> {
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
  forbidden: "You don't have permission to do this for this job — check you're logged in with the right role.",
  invalid_value: 'Enter a weight greater than 0.',
  job_not_found: 'This job could not be found — try reloading.',
  not_found: 'This job could not be found — try reloading.',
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

// Fetch an authenticated binary endpoint (e.g. a generated PDF) and open it in a new tab.
export async function apiDownload(path: string): Promise<void> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(await res.text())
  const url = URL.createObjectURL(await res.blob())
  window.open(url, '_blank')
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}
