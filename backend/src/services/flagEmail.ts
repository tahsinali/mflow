import Organization from '../models/Organization'
import { sendResendEmail, resolveRoleRecipients, esc } from './email'

// Immediate email for the handful of CRITICAL flags that can't wait for someone to open the Live
// Alarms board. Every other flag stays board-only. This is the flag→email bridge: emitFlag() calls
// emailCriticalFlag() after writing the row, so any critical emit site is covered without touching
// the site. Best-effort — never throws, never blocks the flag from being created.
//
// Routing is by ROLE (resolveRoleRecipients), not a hand-kept address list, so a new manager/QM/
// supervisor starts receiving alerts the moment they hold the role. Gated on severity === 'critical'
// so production_shortfall only pages on a zero-output job (its partial variant is a 'warning').
//
// NOT here on purpose: compliance_repeat_fail (→ a future digest, not a page) and
// grain_inspection_pending (already emails via its own hourly sweep).
export const CRITICAL_ALERT_ROLES: Record<string, string[]> = {
  help_request:         ['supervisor', 'plant_manager', 'ops_manager'],
  compliance_incident:  ['quality_manager', 'plant_manager', 'ops_manager'],
  qc_hold:              ['quality_manager', 'plant_manager', 'ops_manager'],
  fg_dispatch_no_stock: ['plant_manager', 'ops_manager', 'supervisor'],
  rush_po:              ['plant_manager', 'ops_manager', 'supervisor'],
  production_shortfall: ['plant_manager', 'ops_manager', 'supervisor'],
  milling_variance:     ['plant_manager', 'ops_manager'],
  // Credit notes (services/creditNoteSweep.ts) — the D18 roles that can act on them.
  credit_note_unexported: ['plant_manager', 'ops_manager', 'accountant'],
  credit_note_deadline:   ['plant_manager', 'ops_manager', 'accountant'],
  // A client PO quoting a price we don't hold. Critical because it is money leaving on an invoice:
  // the PO price is what we bill, so a disagreement left unsettled means the SKU master is quietly
  // wrong for stock valuation and for anyone looking up what we charge.
  sku_price_mismatch:     ['plant_manager', 'ops_manager'],
  // Client PO revisions (services/poRevision.ts). Both are cases a rewrite CANNOT fix by itself:
  // the order moved after goods already shipped, or after the old price was already stamped onto an
  // FG lot / challan line. Money and shipped stock — neither can wait for someone to open a board.
  po_revision_blocked:     ['plant_manager', 'ops_manager'],
  po_revision_price_stale: ['plant_manager', 'ops_manager'],
}

// Subject-line label per alert (the flag `message` carries the specifics).
const ALERT_LABEL: Record<string, string> = {
  help_request:         'Floor help request',
  compliance_incident:  'Stop-work incident',
  qc_hold:              'QC hold — job quarantined',
  fg_dispatch_no_stock: 'Dispatch beyond stock',
  rush_po:              'Rush PO',
  production_shortfall: 'Production shortfall',
  milling_variance:     'Milling target variance',
  credit_note_unexported: 'Credit note not sent to the CA',
  credit_note_deadline:   'Credit note GST deadline',
  sku_price_mismatch:     'PO price differs from the SKU master',
  po_revision_blocked:     'PO revised after dispatch — not applied',
  po_revision_price_stale: 'PO price revised after costing',
}

// Pure: which roles (if any) this flag should page right now. Returns null when the type isn't a
// paging alert or the severity isn't critical — the single source of truth for "does this email?".
export function rolesForCriticalAlert(type: string, severity?: string): string[] | null {
  if (severity !== 'critical') return null
  return CRITICAL_ALERT_ROLES[type] ?? null
}

const BASE = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')
// Where the email should land. Most alerts are worked from the Live Alarms board, but one with its own
// screen should open THAT — a link to a board you then have to navigate out of is a step that gets
// skipped, which is how an alert stops being acted on.
const ALERT_PATH: Record<string, string> = { sku_price_mismatch: '/finished-goods/config' }
const APP_URL = (type?: string) => `${BASE()}${(type && ALERT_PATH[type]) || '/flags'}`
const APP_LABEL = (type?: string) => (type && ALERT_PATH[type] ? 'Open the SKU Catalogue in MFlow →' : 'Open Live Alarms in MFlow →')

// Pure content builder. The flag's own message is the body; the label frames the subject.
export function criticalAlertContent(type: string, message: string, orgName: string): { subject: string; html: string; text: string } {
  const label = ALERT_LABEL[type] ?? type
  const subject = `⚠ ${label} · ${orgName}`
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;color:#111">
      <p style="font-size:15px"><b>${esc(label)}</b> — needs attention now.</p>
      <p style="font-size:14px;color:#333">${esc(message)}</p>
      <p style="font-size:13px;margin-top:16px"><a href="${esc(APP_URL(type))}" style="color:#2563eb">${esc(APP_LABEL(type))}</a></p>
    </div>`
  const text = `${label} — needs attention now.\n\n${message}\n\n${APP_URL(type)}`
  return { subject, html, text }
}

// Best-effort side-effect for emitFlag: if this flag pages, mail the routed roles. Swallows all
// errors (a failed alert email must never break the action that raised the flag).
export async function emailCriticalFlag(input: { orgId: string; type: string; severity?: string; message: string }): Promise<boolean> {
  try {
    const roles = rolesForCriticalAlert(input.type, input.severity)
    if (!roles) return false
    const [org, recipients] = await Promise.all([
      Organization.findOne({ slug: input.orgId }).select('name').lean() as any,
      resolveRoleRecipients(input.orgId, roles),
    ])
    if (!recipients.length) return false
    const { subject, html, text } = criticalAlertContent(input.type, input.message, org?.name ?? input.orgId)
    return await sendResendEmail(recipients, subject, html, text)
  } catch (err) {
    console.error('[flagEmail]', err)
    return false
  }
}
