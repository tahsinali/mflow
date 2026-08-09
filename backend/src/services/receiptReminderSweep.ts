import MaterialPO from '../models/MaterialPO'
import Challan from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import RawMaterial from '../models/RawMaterial'
import PackingMaterial from '../models/PackingMaterial'
import Consumable from '../models/Consumable'
import Organization from '../models/Organization'
import { sendResendEmail, resolvePoRecipients } from './email'
import { istStartOfToday } from './compliance'
import { DigestLine, renderReminderDigest } from './escalation'

// Daily reminder + escalation sweep for stock that was ACTIONED but whose follow-up step is outstanding.
//
// NOTE ON THE PREMISE: the app already HARD-BLOCKS receiving/inspecting without a photo (every /receive
// route rejects a receipt with no photo; grain inspection rejects with no photo). So "received but the
// receipt photo is missing" is a state the system can't reach — a sweep for it would never fire. The real,
// reachable gaps — confirmed with Tahsin — are the two below: the follow-up step simply hasn't been done.
//
//   po_unreceived — a PO is approved/sent (goods ordered/expected) but nothing has been received yet.
//   po_no_grn     — a PO has shipped (≥1 challan still 'dispatched') but no delivery proof (GRN) has
//                   been uploaded for it yet.
//
// (Uninspected quarantined grain lots are handled separately by services/grainInspectionSweep.ts — its
// tiered flag+email escalation owns that concern, so this sweep deliberately does not duplicate it.)
//
// RECIPIENTS: every one of these overdue items is mailed to the org's configured PO/GRN notification
// distro (System Admin → poNotifyEmails) — the single recipient list for all PO/GRN mail. There is NO
// per-owner or role-based escalation ladder: individuals are never nudged just for having recorded a
// dispatch or holding a manager role. Everyone on the distro gets the same consolidated digest.

const DAY = 24 * 60 * 60 * 1000
const APP_URL = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')

// Whole IST-calendar-days between an anchor timestamp and now. Both ends snap to IST-midnight, so an item
// created earlier today is age 0 (no email yet) and yesterday's is age 1 — matching "after 1 day, email".
export function ageDaysIST(anchor: Date, now: Date): number {
  return Math.floor((istStartOfToday(now).getTime() - istStartOfToday(anchor).getTime()) / DAY)
}

export interface ReminderItem {
  source: 'po_unreceived' | 'po_no_grn'
  refId: string
  title: string
  sourceLabel: string
  ageDays: number
  responsibleUids: string[]   // the specific owner(s) of the item, if known
  responsibleRoles: string[]  // role(s) that own it when there is no single owner
}

const KIND_LABEL: Record<string, string> = {
  packing: 'Packing', raw: 'Grain', intermediate: 'Material', whitelabel: 'White-label', consumable: 'Consumable',
}

// Which stock collection a PO line's materialId points to, by kind (mirrors MaterialPO's kind comment).
// whitelabel lines ref ClientSkuMapping, which carries no lead time → those POs anchor on approval date.
function leadTimeModelForKind(kind: string): any {
  if (kind === 'packing') return PackingMaterial
  if (kind === 'consumable') return Consumable
  if (kind === 'raw' || kind === 'intermediate') return RawMaterial
  return null
}

// A PO that is approved/sent but not yet received. No single receiver exists yet, so ownership is the
// inventory-manager role (whoever receives goods). The clock is EXPECTED DELIVERY, not the PO date:
// expected = approval + the PO's slowest supplier lead time (RawMaterial/PackingMaterial/Consumable
// `leadTimeDays`), so a long-lead order isn't nagged before its goods are even due. A PO is "overdue to
// receive" only once its longest-lead line should have arrived; unconfigured lead times count as 0.
async function poUnreceivedItems(orgId: string, now: Date): Promise<ReminderItem[]> {
  const pos = await MaterialPO.find({ orgId, status: { $in: ['approved', 'sent'] } })
    .select('poNumber kind approvedAt createdAt vendorId lines.materialId').populate('vendorId', 'name').lean()

  // Bulk-resolve lead times: gather line materialIds per collection, one query each, into id → days.
  const idsByModel = new Map<any, Set<string>>()
  for (const po of pos as any[]) {
    const model = leadTimeModelForKind(po.kind)
    if (!model) continue
    if (!idsByModel.has(model)) idsByModel.set(model, new Set())
    for (const l of (po.lines ?? [])) if (l.materialId) idsByModel.get(model)!.add(String(l.materialId))
  }
  const leadById = new Map<string, number>()
  for (const [model, ids] of idsByModel) {
    if (!ids.size) continue
    const docs = await model.find({ _id: { $in: [...ids] } }).select('leadTimeDays').lean()
    for (const d of docs as any[]) leadById.set(String(d._id), Number(d.leadTimeDays) || 0)
  }

  return (pos as any[]).map(po => {
    const vendor = po.vendorId?.name ?? 'vendor'
    const leadDays = Math.max(0, ...(po.lines ?? []).map((l: any) => leadById.get(String(l.materialId)) ?? 0))
    const expected = new Date(new Date(po.approvedAt ?? po.createdAt).getTime() + leadDays * DAY)
    return {
      source: 'po_unreceived' as const,
      refId: String(po._id),
      title: `${KIND_LABEL[po.kind] ?? 'Purchase'} PO ${po.poNumber ?? ''} · ${vendor} · not received`,
      sourceLabel: 'Purchase orders awaiting receipt',
      ageDays: ageDaysIST(expected, now),   // whole days PAST expected delivery
      responsibleUids: [],
      responsibleRoles: ['inventory_manager'],
    }
  })
}

// A PO that has shipped (≥1 challan still in 'dispatched') but whose GRN hasn't been uploaded — once any
// GRN lands, commitGrn flips the PO's challans to reconciled/discrepancy so they leave this set. Aged from
// the PO's LATEST dispatch (a partial PO isn't nagged before its most recent load). Owned by the
// dispatcher(s) of its challans.
async function poNoGrnItems(orgId: string, now: Date): Promise<ReminderItem[]> {
  const chs = await Challan.find({ orgId, status: 'dispatched' })
    .select('poNumbers clientGstin clientName dispatchedBy createdBy dispatchedAt createdAt').lean()
  const byPo = new Map<string, { po: string; gstin: string; clientName: string; latest: Date; owners: Set<string> }>()
  for (const c of chs as any[]) {
    const po = ((c.poNumbers as string[]) ?? [])[0]
    if (!po) continue
    const gstin = (c.clientGstin as string) ?? ''
    const k = `${po}|||${gstin}`
    const at = new Date((c.dispatchedAt ?? c.createdAt) as Date)
    const e = byPo.get(k) ?? { po, gstin, clientName: (c.clientName as string) ?? 'client', latest: at, owners: new Set<string>() }
    if (at > e.latest) e.latest = at
    const owner = (c.dispatchedBy ?? c.createdBy) as string
    if (owner) e.owners.add(owner)
    byPo.set(k, e)
  }
  const items: ReminderItem[] = []
  for (const e of byPo.values()) {
    const gr = await GrnReceipt.findOne({ orgId, poNumber: e.po, clientGstin: e.gstin }).select('grns').lean() as any
    if (gr && (gr.grns as any[])?.length) continue
    items.push({
      source: 'po_no_grn',
      refId: `${e.po}|||${e.gstin}`,
      title: `PO ${e.po} to ${e.clientName} · GRN not uploaded`,
      sourceLabel: 'Shipped POs awaiting delivery proof (GRN)',
      ageDays: ageDaysIST(e.latest, now),
      responsibleUids: [...e.owners],
      responsibleRoles: [],
    })
  }
  return items
}

// Every outstanding item in one org that is at least one day old (day 0 gets no email).
export async function collectReminderItems(orgId: string, now: Date = new Date()): Promise<ReminderItem[]> {
  const [pos, poNoGrn] = await Promise.all([
    poUnreceivedItems(orgId, now),
    poNoGrnItems(orgId, now),
  ])
  return [...pos, ...poNoGrn].filter(i => i.ageDays >= 1)
}

export interface ReminderDigest { to: string; subject: string; html: string; text: string; itemCount: number }

// Build one consolidated digest of every overdue item and address it to the org's configured PO/GRN
// notification distro (poNotifyEmails). Every recipient gets the same digest — no per-owner routing,
// no escalation ladder. Empty when there are no items or the distro is unset.
export async function buildReminderDigests(
  orgId: string, orgName: string, items: ReminderItem[], _now: Date = new Date(),
): Promise<ReminderDigest[]> {
  if (!items.length) return []
  const org = await Organization.findOne({ slug: orgId }).select('settings.poNotifyEmails').lean() as any
  const recipients = resolvePoRecipients(org?.settings)
  if (!recipients.length) return []
  const lines: DigestLine[] = items.map(it => ({
    title: it.title,
    sourceLabel: it.sourceLabel,
    ageDays: it.ageDays,
    note: `${it.ageDays} day${it.ageDays === 1 ? '' : 's'} overdue`,
  }))
  const rendered = renderReminderDigest(orgName, lines, APP_URL())
  return recipients.map(to => ({ to, itemCount: lines.length, ...rendered }))
}

export interface ReminderSweepResult { orgId: string; items: number; digests: number; sent: number }

// Sweep one org: find outstanding items, build per-person digests, send. Best-effort; a no-op without
// RESEND_API_KEY (sendResendEmail short-circuits). Idempotent-per-day by scheduling (one run/day), matching
// the finance digest — it holds no per-day "already sent" marker, so a manual double-run would re-send.
export async function receiptReminderSweep(orgId: string, now: Date = new Date()): Promise<ReminderSweepResult> {
  const org = await Organization.findOne({ slug: orgId }).select('name').lean() as any
  const items = await collectReminderItems(orgId, now)
  const digests = await buildReminderDigests(orgId, org?.name ?? orgId, items, now)
  let sent = 0
  for (const d of digests) {
    if (await sendResendEmail([d.to], d.subject, d.html, d.text)) sent++
  }
  return { orgId, items: items.length, digests: digests.length, sent }
}

// Cron entry point: sweep every org.
export async function runReceiptReminderSweepAllOrgs(now: Date = new Date()): Promise<ReminderSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: ReminderSweepResult[] = []
  for (const o of orgs) out.push(await receiptReminderSweep((o as any).slug, now))
  return out
}
