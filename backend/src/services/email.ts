import Organization from '../models/Organization'
import User from '../models/User'
import MaterialPO from '../models/MaterialPO'
import Consumable from '../models/Consumable'
import RawMaterial from '../models/RawMaterial'
import PackingMaterial from '../models/PackingMaterial'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { computePoTotals } from './poTotals'

// Transactional email for PO lifecycle events (raised-for-approval, approved, stock-received). Sent
// via Resend's REST API using the global fetch — no SDK dependency. The whole thing is best-effort:
// notifyPoEvent NEVER throws (callers fire-and-forget with `void`), and it hard-returns when no API
// key is configured, so dev + tests do zero network / DB work unless a key is explicitly present.

export type PoEmailEvent = 'raised_for_approval' | 'approved' | 'received' | 'rejected'

const EVENT_SUBJECT: Record<PoEmailEvent, string> = {
  raised_for_approval: 'PO raised for approval',
  approved: 'PO approved',
  received: 'Stock received against PO',
  rejected: 'PO rejected',
}

const KIND_LABEL: Record<string, string> = {
  packing: 'Packing materials', raw: 'Raw materials', intermediate: 'Intermediate materials',
  whitelabel: 'White-label goods', consumable: 'Consumables',
}

// Best-effort deep link into the relevant PO page. Falls back to the app root.
const KIND_PATH: Record<string, string> = {
  consumable: '/consumables', raw: '/raw-materials', packing: '/materials',
  intermediate: '/intermediate-materials', whitelabel: '/white-label',
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Validate + de-duplicate a raw list of email strings (lower-cased, trimmed). Shared by every
// recipient resolver so the "who gets mailed" rules are identical across features.
export function dedupeEmails(raw: (string | undefined | null)[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const e of raw ?? []) {
    const v = String(e || '').trim().toLowerCase()
    if (v && EMAIL_RE.test(v) && !seen.has(v)) { seen.add(v); out.push(v) }
  }
  return out
}

// PO / inbound-GRN alert recipients: the roles that own purchasing (plant/ops manager + inventory
// manager) — resolved live so a new manager auto-receives and a departed one stops — UNION the
// hand-kept settings.poNotifyEmails, kept additive so external recipients (e.g. an owner's personal
// inbox or an off-system buyer) are never silently dropped. Empty ⇒ nobody gets mailed.
export async function resolvePoRecipients(orgId: string, settings: { poNotifyEmails?: string[] } | undefined): Promise<string[]> {
  const roleEmails = await resolveRoleRecipients(orgId, ['plant_manager', 'ops_manager', 'inventory_manager'])
  return dedupeEmails([...roleEmails, ...(settings?.poNotifyEmails ?? [])])
}

// People-based recipients: every ACTIVE user in the org holding any of `roles`, addressed at their
// notifyEmail (the real reachable inbox) and falling back to the login email when unset. Used by
// role-targeted escalations (e.g. "a lot has sat uninspected — tell the managers") where the audience
// is defined by who holds a role, not a hand-maintained address list. Empty roles ⇒ nobody.
export async function resolveRoleRecipients(orgId: string, roles: string[]): Promise<string[]> {
  if (!roles.length) return []
  const users = await User.find({ orgId, roles: { $in: roles }, isActive: { $ne: false } } as any)
    .select('email notifyEmail').lean()
  return dedupeEmails(users.map(u => (u as any).notifyEmail || (u as any).email))
}

export const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
export const esc = (s: string) => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string))

// Best-effort transactional send via Resend's REST API (global fetch — no SDK). Never throws;
// hard-returns false when no API key is set or there are no recipients, so dev + tests stay silent.
// `fromOverride` lets a caller brand its own sender (e.g. finance emails); else the PO default.
export async function sendResendEmail(to: string[], subject: string, html: string, text: string, fromOverride?: string): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey || to.length === 0) return false
  const from = fromOverride || process.env.PO_EMAIL_FROM || 'MFlow <notifications@mflow.web.app>'
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, html, text }),
    })
    if (!resp.ok) { console.error('[email] resend', resp.status, await resp.text().catch(() => '')); return false }
    return true
  } catch (err) {
    console.error('[email]', err); return false
  }
}

export interface PoEmailLine { name: string; qtyOrdered: number; qtyReceived?: number; unitCost?: number; gstRate?: number }
export interface PoEmailContext {
  event: PoEmailEvent
  poNumber: string
  kind: string
  vendorName: string
  status: string
  raisedByName?: string // who raised the PO (createdByName) — shown on every event as "Raised by"
  actorName?: string    // who performed THIS event (approver / rejecter / receiver); omitted on raise
  lines: PoEmailLine[]
  grandTotal: number
  url: string
}

// Pure content builder — subject + HTML + text. Kept separate so it can be unit-tested without any
// network. Event framing differs; the line table + totals are shared.
export function poEmailContent(ctx: PoEmailContext): { subject: string; html: string; text: string } {
  const kindLabel = KIND_LABEL[ctx.kind] ?? 'Materials'
  const subject = `${EVENT_SUBJECT[ctx.event]} · ${ctx.poNumber} · ${ctx.vendorName}`
  const showReceived = ctx.event === 'received'
  const k = kindLabel.toLowerCase()
  const intro =
    ctx.event === 'raised_for_approval' ? `A ${k} purchase order needs approval.`
    : ctx.event === 'approved' ? `A ${k} purchase order has been approved.`
    : ctx.event === 'rejected' ? `A ${k} purchase order was rejected.`
    : `Stock has been received against a ${k} purchase order.`

  const rows = ctx.lines.map(l => {
    const cost = l.unitCost != null ? rupees(l.unitCost) : '—'
    const recvd = showReceived ? `<td style="text-align:right;padding:4px 8px">${l.qtyReceived ?? 0}/${l.qtyOrdered}</td>` : ''
    return `<tr><td style="padding:4px 8px">${esc(l.name)}</td>`
      + `<td style="text-align:right;padding:4px 8px">${l.qtyOrdered}</td>`
      + recvd
      + `<td style="text-align:right;padding:4px 8px">${cost}</td>`
      + `<td style="text-align:right;padding:4px 8px">${l.gstRate ?? 0}%</td></tr>`
  }).join('')
  const recvdHead = showReceived ? '<th style="text-align:right;padding:4px 8px">Received</th>' : ''

  // Who's involved — always the raiser, plus the person who performed this event, each clearly labelled
  // (so "By" is never ambiguous and approvals/rejections name their actor).
  const actorLabel = ctx.event === 'approved' ? 'Approved by'
    : ctx.event === 'rejected' ? 'Rejected by'
    : ctx.event === 'received' ? 'Received by' : 'By'
  const people: [string, string][] = []
  if (ctx.raisedByName) people.push(['Raised by', ctx.raisedByName])
  if (ctx.actorName) people.push([actorLabel, ctx.actorName])
  const peopleHtml = people
    .map(([l, v]) => `<tr><td style="padding:2px 0;color:#666">${l}</td><td style="padding:2px 0">${esc(v)}</td></tr>`)
    .join('')
  const peopleText = people.map(([l, v]) => `\n${l}: ${v}`).join('')

  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;color:#111">
      <p style="font-size:15px">${esc(intro)}</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px;margin:12px 0">
        <tbody>
          <tr><td style="padding:2px 0;color:#666">PO number</td><td style="padding:2px 0"><b>${esc(ctx.poNumber)}</b></td></tr>
          <tr><td style="padding:2px 0;color:#666">Category</td><td style="padding:2px 0">${esc(kindLabel)}</td></tr>
          <tr><td style="padding:2px 0;color:#666">Vendor</td><td style="padding:2px 0">${esc(ctx.vendorName)}</td></tr>
          <tr><td style="padding:2px 0;color:#666">Status</td><td style="padding:2px 0">${esc(ctx.status)}</td></tr>
          ${peopleHtml}
        </tbody>
      </table>
      <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee">
        <thead><tr style="background:#f7f7f7">
          <th style="text-align:left;padding:4px 8px">Item</th>
          <th style="text-align:right;padding:4px 8px">Qty</th>
          ${recvdHead}
          <th style="text-align:right;padding:4px 8px">₹/unit</th>
          <th style="text-align:right;padding:4px 8px">GST</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="font-size:14px;margin:12px 0"><b>Total (incl. GST): ${rupees(ctx.grandTotal)}</b></p>
      <p style="font-size:13px"><a href="${esc(ctx.url)}" style="color:#2563eb">Open in MFlow →</a></p>
    </div>`
  const textLines = ctx.lines.map(l =>
    `- ${l.name}: ${l.qtyOrdered}${showReceived ? ` (received ${l.qtyReceived ?? 0})` : ''}`
    + `${l.unitCost != null ? ` @ ${rupees(l.unitCost)}` : ''}`)
  const text = `${intro}\n\nPO ${ctx.poNumber} · ${kindLabel} · ${ctx.vendorName}\nStatus: ${ctx.status}`
    + `${peopleText}\n\n${textLines.join('\n')}\n\nTotal (incl. GST): ${rupees(ctx.grandTotal)}\n\n${ctx.url}`
  return { subject, html, text }
}

// Resolve every line's display name across the four material collections (line ids are unique
// ObjectIds, so cross-collection lookup can't collide).
async function resolveLineNames(orgId: string, ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const [cons, raws, packs, skus] = await Promise.all([
    Consumable.find({ _id: { $in: ids }, orgId }).select('name').lean(),
    RawMaterial.find({ _id: { $in: ids }, orgId }).select('name').lean(),
    PackingMaterial.find({ _id: { $in: ids }, orgId }).select('name').lean(),
    ClientSkuMapping.find({ _id: { $in: ids }, orgId }).select('productLabel clientSku').lean(),
  ])
  for (const m of cons as any[]) map.set(String(m._id), m.name)
  for (const m of raws as any[]) map.set(String(m._id), m.name)
  for (const m of packs as any[]) map.set(String(m._id), m.name)
  for (const m of skus as any[]) map.set(String(m._id), m.productLabel || m.clientSku)
  return map
}

// Send `event` for one PO to the org's configured recipients. Best-effort: never throws, hard-returns
// when RESEND_API_KEY is unset. Callers fire-and-forget: `void notifyPoEvent(orgId, id, 'received')`.
export async function notifyPoEvent(orgId: string, poId: string, event: PoEmailEvent, actorNameOverride?: string): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) return   // email disabled — no network, no DB reads (keeps dev + tests silent)
  try {
    const [org, po] = await Promise.all([
      Organization.findOne({ slug: orgId }).lean(),
      MaterialPO.findOne({ _id: poId, orgId }).populate('vendorId', 'name gstin').lean(),
    ])
    if (!po) return
    const recipients = await resolvePoRecipients(orgId, (org as any)?.settings)
    if (recipients.length === 0) return

    const lines = (po as any).lines ?? []
    const nameMap = await resolveLineNames(orgId, lines.map((l: any) => String(l.materialId)))
    const vendor = (po as any).vendorId as any
    const totals = computePoTotals(
      lines.map((l: any) => ({ name: nameMap.get(String(l.materialId)) ?? 'Item', qty: l.qtyOrdered,
        unitCost: l.unitCost ?? l.estUnitCost, gstRate: l.gstRate })),
      (org as any)?.company?.gstin, vendor?.gstin,
    )
    // The raiser is shown on every event as "Raised by"; the actor is whoever performed THIS event
    // (approver / rejecter / receiver) and is omitted on a raise (the raiser already covers it).
    const raisedByName = (po as any).createdByName || undefined
    const actorName = event === 'raised_for_approval' ? undefined
      : actorNameOverride
        ?? (event === 'approved' ? (po as any).approvedByName
          : event === 'received' ? (po as any).receivedByName : undefined)

    const { subject, html, text } = poEmailContent({
      event, poNumber: (po as any).poNumber, kind: (po as any).kind, vendorName: vendor?.name ?? 'Vendor',
      status: event === 'rejected' ? 'rejected' : (po as any).status, raisedByName, actorName,
      lines: lines.map((l: any) => ({ name: nameMap.get(String(l.materialId)) ?? 'Item',
        qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived, unitCost: l.unitCost ?? l.estUnitCost, gstRate: l.gstRate })),
      grandTotal: totals.grandTotal,
      url: `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}${KIND_PATH[(po as any).kind] ?? ''}`,
    })

    const from = process.env.PO_EMAIL_FROM || 'MFlow <notifications@mflow.web.app>'
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: recipients, subject, html, text }),
    })
    if (!resp.ok) console.error('[po email] resend', resp.status, await resp.text().catch(() => ''))
  } catch (err) {
    console.error('[po email]', err)
  }
}
