import BlinkitSession from '../models/BlinkitSession'
import { seal, open } from './secretBox'

// HTTP client for Blinkit's partner portal (partnersbiz.com) — plain fetch, no browser. Every call here
// is one the portal's own web app makes; they were read off the live app on 2026-11-11:
//   POST /auth/api/v1/email/send_otp     form email_id                 → OTP mailed to that address
//   POST /auth/api/v1/email/verify_otp   form email_id, verify_code    → { access_token, refresh_token }
//   POST /auth/api/v1/tokens/rotate      form refresh_token (+ access_token header) → a NEW pair
//   GET  /v1/get-user-entities/                                        → the org's portal entities
//   POST /v1/reports/sales-details-excel/ {filters:{created_at__gte,created_at__lte}} → queues a report
//   POST /v1/report-requests/            {}                            → the last 20 requests + state
//   GET  /v1/report-requests/download//<id>/                           → a signed S3 link to the CSV
//   POST /v1/get-soh-details/            {filters:{},order_by:[]}      → stock on hand, per warehouse
// The portal can change any of these without notice; every failure is a named BlinkitPortalError so the
// "pulse didn't run" email says which step broke.

const BASE = 'https://partnersbiz.com'
// The portal's public API-gateway client id (window.SUPPLY_KONG_CLIENT_ID in its config.js) — the same
// for every visitor, not a secret. Overridable in case the portal rotates it.
const API_KEY = () => process.env.BLINKIT_API_KEY || 'fe25a1da-d76e-4da1-a7bf-175e8ecf130f'
const DAY = 24 * 60 * 60 * 1000
const REFRESH_LIFETIME_MS = 7 * DAY

export class BlinkitPortalError extends Error {
  constructor(public code: string, public detail: Record<string, unknown> = {}) { super(code) }
}

// Swappable for tests.
let fetchImpl: typeof fetch = (...a) => fetch(...a)
let sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
let clock = () => Date.now()
export function __setPortalTestHooks(h: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number }) {
  if (h.fetch) fetchImpl = h.fetch
  if (h.sleep) sleep = h.sleep
  if (h.now) clock = h.now
}

export interface PortalAuth { accessToken: string; entityId: string; entityType: string; vendorId: string }

function baseHeaders(accessToken?: string): Record<string, string> {
  const h: Record<string, string> = {
    'x-api-key': API_KEY(), App_client: 'partnerbiz-web', service: 'partnersbiz', 'X-Requested-With-App': 'partnersbiz',
  }
  if (accessToken) { h.token = accessToken; h.access_token = accessToken }
  return h
}
function apiHeaders(a: PortalAuth): Record<string, string> {
  return {
    ...baseHeaders(a.accessToken), 'x-vendor-id': a.vendorId, 'X-Entity-Id': a.entityId, 'X-Entity-Type': a.entityType,
    'content-type': 'application/json',
  }
}

async function call(step: string, url: string, init: RequestInit): Promise<any> {
  let resp: Response
  try { resp = await fetchImpl(url, init) } catch (e) { throw new BlinkitPortalError(`${step}_network`, { message: String(e).slice(0, 200) }) }
  const text = await resp.text()
  let body: any = null
  try { body = text ? JSON.parse(text) : null } catch { /* not JSON */ }
  if (resp.status === 401 || resp.status === 403) throw new BlinkitPortalError(`${step}_unauthorized`, { status: resp.status })
  if (!resp.ok) throw new BlinkitPortalError(`${step}_http_${resp.status}`, { status: resp.status })
  return body
}

const form = (o: Record<string, string>) => new URLSearchParams(o).toString()
const formInit = (accessToken: string | undefined, o: Record<string, string>): RequestInit => ({
  method: 'POST', headers: { ...baseHeaders(accessToken), 'content-type': 'application/x-www-form-urlencoded' }, body: form(o),
})

// A token pair, wherever the portal put it (top level for rotate; verify_otp may nest it under data).
function tokensFrom(body: any): { access: string; refresh: string; accessTtlSec: number } | null {
  for (const o of [body, body?.data, body?.data?.data]) {
    if (o && typeof o.access_token === 'string' && typeof o.refresh_token === 'string') {
      return { access: o.access_token, refresh: o.refresh_token, accessTtlSec: Number(o.access_token_expiry) || 86400 }
    }
  }
  return null
}

export async function sendOtp(email: string): Promise<void> {
  await call('send_otp', `${BASE}/auth/api/v1/email/send_otp`, formInit(undefined, { email_id: email }))
}

async function verifyOtp(email: string, code: string) {
  const body = await call('verify_otp', `${BASE}/auth/api/v1/email/verify_otp`, formInit(undefined, { email_id: email, verify_code: code }))
  const t = tokensFrom(body)
  if (!t) throw new BlinkitPortalError('verify_otp_no_tokens')
  return t
}

async function rotate(access: string, refresh: string) {
  const body = await call('rotate', `${BASE}/auth/api/v1/tokens/rotate`, formInit(access, { refresh_token: refresh }))
  const t = tokensFrom(body)
  if (!t) throw new BlinkitPortalError('rotate_no_tokens')
  return t
}

// The org's manufacturer entity. The login can also see vendor entities (the distributor's), but sales
// and stock are reported against the manufacturer.
async function manufacturerEntity(access: string) {
  const body = await call('entities', `${BASE}/v1/get-user-entities/`, { headers: baseHeaders(access) })
  const list: any[] = body?.data?.data?.entities ?? []
  const m = list.find(e => e?.type === 'manufacturer' && !e?.disabled)
  if (!m) throw new BlinkitPortalError('no_manufacturer_entity', { entities: list.length })
  return { entityId: String(m.id), entityType: 'manufacturer', vendorId: String(m.external_id) }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────────────

export const OTP_WAIT_MS = 150_000
const OTP_POLL_MS = 3_000

async function saveTokens(orgId: string, t: { access: string; refresh: string; accessTtlSec: number }, extra: Record<string, unknown> = {}) {
  const now = Date.now()
  await BlinkitSession.updateOne({ orgId }, {
    $set: {
      accessTokenEnc: seal(t.access), refreshTokenEnc: seal(t.refresh),
      accessExpiresAt: new Date(now + t.accessTtlSec * 1000), refreshExpiresAt: new Date(now + REFRESH_LIFETIME_MS),
      ...extra,
    },
  }, { upsert: true })
}

// Log in with an email OTP. The code reaches us by mail (inboundBlinkitOtp → pendingOtp); this waits for
// a code that arrived after its own request, then spends it — it is cleared whether or not it worked.
async function otpLogin(orgId: string, email: string): Promise<{ access: string; refresh: string; accessTtlSec: number }> {
  const requestedAt = new Date()
  await BlinkitSession.updateOne({ orgId }, { $set: { otpRequestedAt: requestedAt, pendingOtp: { code: null, receivedAt: null } } }, { upsert: true })
  await sendOtp(email)
  const deadline = clock() + OTP_WAIT_MS
  while (clock() < deadline) {
    await sleep(OTP_POLL_MS)
    const s = await BlinkitSession.findOne({ orgId }).select('pendingOtp').lean() as any
    const p = s?.pendingOtp
    if (p?.code && p.receivedAt && new Date(p.receivedAt) >= requestedAt) {
      await BlinkitSession.updateOne({ orgId }, { $set: { pendingOtp: { code: null, receivedAt: null } } })
      return verifyOtp(email, String(p.code))
    }
  }
  throw new BlinkitPortalError('otp_not_received', { waitedSec: Math.round(OTP_WAIT_MS / 1000) })
}

// A usable session for this run. Rotates every time (a fresh 7-day refresh token each day is what keeps
// the session alive without OTPs); falls back to an OTP login only when there is nothing to rotate or
// the portal refuses the rotation.
export async function ensureSession(orgId: string, loginEmail: string): Promise<PortalAuth & { loggedIn: boolean }> {
  const s = await BlinkitSession.findOne({ orgId }).lean() as any
  let tokens: { access: string; refresh: string; accessTtlSec: number } | null = null
  let loggedIn = false
  if (s?.accessTokenEnc && s?.refreshTokenEnc) {
    try {
      tokens = await rotate(open(s.accessTokenEnc), open(s.refreshTokenEnc))
    } catch (e) {
      // Unauthorized = the session is gone (expired or logged out elsewhere) → OTP. Anything else (portal
      // down, network) is NOT a reason to burn an OTP; let the run fail and say so.
      if (!(e instanceof BlinkitPortalError && /unauthorized|http_400/.test(e.code))) throw e
    }
  }
  if (!tokens) {
    if (!loginEmail) throw new BlinkitPortalError('no_login_email')
    tokens = await otpLogin(orgId, loginEmail)
    loggedIn = true
  }
  let ent = s?.entityId ? { entityId: s.entityId, entityType: s.entityType || 'manufacturer', vendorId: s.vendorId } : null
  if (!ent || loggedIn) ent = await manufacturerEntity(tokens.access)
  await saveTokens(orgId, tokens, { ...ent, ...(loggedIn ? { lastLoginAt: new Date() } : {}) })
  return { accessToken: tokens.access, ...ent, loggedIn }
}

// ── Reports ──────────────────────────────────────────────────────────────────────────────────────────

const REPORT_TYPE = 'Sales Details Excel'
export const REPORT_WAIT_MS = 120_000
const REPORT_POLL_MS = 5_000

async function listReports(a: PortalAuth): Promise<any[]> {
  const body = await call('list_reports', `${BASE}/v1/report-requests/`, { method: 'POST', headers: apiHeaders(a), body: '{}' })
  return body?.data?.reports ?? []
}

// Queue the sales report for [from, to] (YYYY-MM-DD, inclusive), wait for the portal to build it, and
// return the CSV text. The request is found by the id the portal returns or, failing that, as the newest
// sales report with exactly these dates that wasn't in the list before we asked.
export async function downloadSalesCsv(a: PortalAuth, from: string, to: string): Promise<{ csv: string; reportId: string }> {
  const before = new Set((await listReports(a)).map(r => String(r.id)))
  const queued = await call('request_report', `${BASE}/v1/reports/sales-details-excel/`, {
    method: 'POST', headers: apiHeaders(a), body: JSON.stringify({ filters: { created_at__gte: from, created_at__lte: to } }),
  })
  const queuedId = queued?.data?.id ?? queued?.data?.report_id ?? queued?.id ?? null

  const deadline = clock() + REPORT_WAIT_MS
  let report: any = null
  while (clock() < deadline) {
    await sleep(REPORT_POLL_MS)
    const list = await listReports(a)
    report = queuedId != null
      ? list.find(r => String(r.id) === String(queuedId))
      : list.find(r => r.type === REPORT_TYPE && !before.has(String(r.id))
          && r.comments?.filters?.created_at__gte === from && r.comments?.filters?.created_at__lte === to)
    if (report?.state === 'success') break
    if (report && /fail|error/i.test(String(report.state))) throw new BlinkitPortalError('report_failed', { reportId: report.id, state: report.state })
  }
  if (report?.state !== 'success') throw new BlinkitPortalError('report_not_ready', { waitedSec: Math.round(REPORT_WAIT_MS / 1000), state: report?.state ?? 'not_found' })

  const dl = await call('download_link', `${BASE}/v1/report-requests/download//${report.id}/`, { headers: apiHeaders(a) })
  const url = dl?.data?.download_url
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) throw new BlinkitPortalError('no_download_url', { reportId: report.id })
  let resp: Response
  try { resp = await fetchImpl(url) } catch (e) { throw new BlinkitPortalError('download_network', { message: String(e).slice(0, 200) }) }
  if (!resp.ok) throw new BlinkitPortalError(`download_http_${resp.status}`, { reportId: report.id })
  return { csv: await resp.text(), reportId: String(report.id) }
}

export interface PortalStockRow {
  facilityId: string; facilityName: string; itemId: string; itemName: string
  backendQty: number; frontendQty: number; snapshotDay: string
}

// Stock on hand. The portal pages at 100 rows; the account has ~54 today. If it ever outgrows a page the
// pulse is still sent, but the run notes that stock was cut short rather than pretending it's complete.
export async function fetchStockOnHand(a: PortalAuth): Promise<{ rows: PortalStockRow[]; total: number }> {
  const body = await call('stock', `${BASE}/v1/get-soh-details/`, {
    method: 'POST', headers: apiHeaders(a), body: JSON.stringify({ filters: {}, order_by: [] }),
  })
  const raw: any[] = body?.data?.data ?? []
  const rows = raw.map(r => ({
    facilityId: String(r.backend_facility_id ?? ''), facilityName: String(r.backend_facility_name ?? '').trim(),
    itemId: String(r.item_id ?? ''), itemName: String(r.item_name ?? '').trim(),
    backendQty: Number(r.backend_inv_qty) || 0, frontendQty: Number(r.frontend_inv_qty) || 0,
    snapshotDay: String(r.created_at ?? '').slice(0, 10),
  })).filter(r => r.facilityId && r.itemId && /^\d{4}-\d{2}-\d{2}$/.test(r.snapshotDay))
  return { rows, total: Number(body?.data?.total_count) || rows.length }
}
