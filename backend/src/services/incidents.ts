import mongoose from 'mongoose'
import Expense from '../models/Expense'
import Vendor from '../models/Vendor'
import { pickPhotos, COMPLIANCE_TYPES, type ComplianceType } from './compliance'
import { upsertPayableForExpense, upsertSettledCashOutForExpense } from './accountEntries'
import { ROLES } from './roles'

// The category incident/repair spend lands in. Kept in sync with the `maintenance` entry in
// DEFAULT_EXPENSE_CATEGORIES (routes/reimbursements). Defined locally rather than imported to keep
// this service free of a dependency on a route module. Snapshotted onto the spawned Expense line, so
// it works even for orgs whose configured category list omits it.
const MAINTENANCE_CATEGORY = { key: 'maintenance', label: 'Maintenance & Repair' }

export const INCIDENT_URGENCIES = ['note', 'attention', 'stop_work'] as const
export const isIncidentType = (t: any): t is ComplianceType => COMPLIANCE_TYPES.includes(t)

const TYPE_LABEL: Record<ComplianceType, string> = {
  maintenance: 'Maintenance', hygiene: 'Hygiene', pest: 'Pest control', general: 'General',
}

// ── input allowlists (never spread req.body) ──────────────────────────────────────

// A reference-only material/parts list. Trim, drop blanks, cap count + field lengths. `cost` is kept
// as a number when finite ≥ 0. NOT a stock movement — purely reference + costing.
export function pickMaterials(raw: any): { item: string; qty?: number; unit?: string; cost?: number }[] {
  if (!Array.isArray(raw)) return []
  const out: { item: string; qty?: number; unit?: string; cost?: number }[] = []
  for (const r of raw) {
    const item = typeof r?.item === 'string' ? r.item.trim().slice(0, 160) : ''
    if (!item) continue
    const line: { item: string; qty?: number; unit?: string; cost?: number } = { item }
    const qty = Number(r?.qty)
    if (r?.qty != null && Number.isFinite(qty) && qty >= 0) line.qty = qty
    if (typeof r?.unit === 'string' && r.unit.trim()) line.unit = r.unit.trim().slice(0, 24)
    const cost = Number(r?.cost)
    if (r?.cost != null && Number.isFinite(cost) && cost >= 0) line.cost = Math.round(cost * 100) / 100
    out.push(line)
    if (out.length === 30) break
  }
  return out
}

// The report half of an incident. Returns null on an invalid urgency so the route can 400 rather than
// store an untriageable report.
export function pickIncidentReport(b: any, uid: string): {
  type: ComplianceType; urgency: string; location: string; notes: string; photos: { url: string; by: string }[]
} | null {
  if (!isIncidentType(b?.type)) return null
  const urgency = b?.urgency
  if (!(INCIDENT_URGENCIES as readonly string[]).includes(urgency)) return null
  return {
    type: b.type,
    urgency,
    location: typeof b?.location === 'string' ? b.location.trim().slice(0, 160) : '',
    notes: typeof b?.notes === 'string' ? b.notes.trim().slice(0, 1000) : '',
    photos: pickPhotos(b?.photos, uid),
  }
}

// Assignment: any number of named people plus any number of roles (a doer person OR role). Same
// parallel-array shape and de-dup rules as the compliance schedule picker.
const MAX_ASSIGNEES = 25
export function pickAssignment(b: any): { uids: string[]; names: string[]; roles: string[] } {
  const rawUids: unknown[] = Array.isArray(b?.assignedUids) ? b.assignedUids : []
  const rawNames: unknown[] = Array.isArray(b?.assignedNames) ? b.assignedNames : []
  const uids: string[] = [], names: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rawUids.length && uids.length < MAX_ASSIGNEES; i++) {
    const u = rawUids[i]
    if (typeof u !== 'string' || !u.trim() || seen.has(u)) continue
    seen.add(u)
    uids.push(u)
    const n = rawNames[i]
    names.push(typeof n === 'string' ? n.trim().slice(0, 120) : '')
  }
  const rawRoles: unknown[] = Array.isArray(b?.assignedRoles) ? b.assignedRoles : []
  const roles = [...new Set(rawRoles.filter(
    (r): r is string => typeof r === 'string' && (ROLES as readonly string[]).includes(r),
  ))].slice(0, MAX_ASSIGNEES)
  return { uids, names, roles }
}

// The action half — what the doer (or a supervisor logging a reactive repair) recorded.
export function pickAction(b: any, uid: string, name: string): {
  by: string; byName: string; at: Date; notes: string;
  materials: ReturnType<typeof pickMaterials>; photos: { url: string; by: string }[];
  cost: number; vendorId?: mongoose.Types.ObjectId; externalPerformer: string; paymentTiming: 'paid' | 'due'
} {
  const cost = Number(b?.cost)
  return {
    by: uid, byName: name, at: new Date(),
    notes: typeof b?.notes === 'string' ? b.notes.trim().slice(0, 1000) : '',
    materials: pickMaterials(b?.materials),
    photos: pickPhotos(b?.photos, uid),
    cost: Number.isFinite(cost) && cost > 0 ? Math.round(cost * 100) / 100 : 0,
    vendorId: mongoose.isValidObjectId(b?.vendorId) ? new mongoose.Types.ObjectId(b.vendorId) : undefined,
    externalPerformer: typeof b?.externalPerformer === 'string' ? b.externalPerformer.trim().slice(0, 120) : '',
    paymentTiming: b?.paymentTiming === 'due' ? 'due' : 'paid',
  }
}

// ── money handoff ─────────────────────────────────────────────────────────────────

// Spawn an Expense from an incident's accepted action, pre-filled and posted to the AP ledger, then
// hand it to the existing Expense verify/reject loop (the MONEY review). Called once, at approval
// (or at creation for a reactive repair). `loggedBy` is the actor (always supervisor+), never the
// floor doer — so an incident's ₹ never leaks into a worker's own-expenses view. Returns the new
// Expense id, or null when there is no cost to record.
export async function spawnExpenseFromIncident(params: {
  orgId: string
  incident: { _id: any; type: ComplianceType; location?: string }
  action: { at?: Date; notes?: string; photos?: any[]; cost?: number; vendorId?: any; externalPerformer?: string; paymentTiming?: 'paid' | 'due' }
  actorUid: string
  actorName: string
  trusted: boolean
  isTest: boolean
}): Promise<mongoose.Types.ObjectId | null> {
  const { orgId, incident, action, actorUid, actorName, trusted, isTest } = params
  const cost = Number(action.cost) || 0
  if (cost <= 0) return null

  const vendor = action.vendorId
    ? await Vendor.findOne({ _id: action.vendorId, orgId }).select('name paymentTermsDays').lean() as any
    : null
  const payee = vendor?.name || action.externalPerformer || ''
  const shortId = String(incident._id).slice(-6)
  const purpose = `${TYPE_LABEL[incident.type]}: ${incident.location || 'incident'} · #${shortId}`
  const issuedAt: Date = action.at ? new Date(action.at) : new Date()
  const paymentTiming: 'paid' | 'due' = action.paymentTiming === 'due' ? 'due' : 'paid'
  const dueDate = paymentTiming === 'due'
    ? new Date(issuedAt.getTime() + (Number(vendor?.paymentTermsDays) || 0) * 24 * 3600 * 1000)
    : null

  // Reuse the action's photos as the receipt — same {url, by} shape the Expense line stores.
  const receipts = (Array.isArray(action.photos) ? action.photos : [])
    .map((p: any) => (p?.url ? { url: p.url, by: p.by || actorUid } : null))
    .filter(Boolean)

  const now = new Date()
  const history: any[] = [{ event: 'logged', by: actorUid, byName: actorName, at: now }]
  const set: any = {
    orgId,
    loggedBy: actorUid, loggedByName: actorName,
    payee, purpose, paidVia: '',
    paymentTiming, dueDate,
    source: 'manual',
    status: trusted ? 'verified' : 'logged',
    lines: [{
      categoryKey: MAINTENANCE_CATEGORY.key,
      categoryLabel: MAINTENANCE_CATEGORY.label,
      description: (action.notes || '').slice(0, 500),
      amount: Math.round(cost * 100) / 100,
      expenseDate: issuedAt,
      receipts,
      noReceipt: receipts.length === 0,
      noReceiptReason: receipts.length === 0 ? 'Auto-generated from incident' : '',
    }],
    total: Math.round(cost * 100) / 100,
    history,
    isTest,
    createdBy: actorUid,
  }
  if (trusted) {
    set.decidedBy = actorUid; set.decidedByName = actorName; set.decidedAt = now
    history.push({ event: 'verified', by: actorUid, byName: actorName, at: now })
  }
  const exp = await Expense.create(set)

  const ledgerArg = {
    _id: exp._id, payee, purpose, categoryLabel: MAINTENANCE_CATEGORY.label, total: cost,
  }
  if (paymentTiming === 'due') {
    await upsertPayableForExpense(orgId, { ...ledgerArg, dueDate, issuedAt })
  } else {
    await upsertSettledCashOutForExpense(orgId, { ...ledgerArg, loggedByName: actorName, loggedAt: issuedAt })
  }
  return exp._id as mongoose.Types.ObjectId
}
