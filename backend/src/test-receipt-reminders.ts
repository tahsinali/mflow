import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'
import MaterialPO from './models/MaterialPO'
import Challan from './models/Challan'
import GrainLot from './models/GrainLot'
import RawMaterial from './models/RawMaterial'
import { makeOrg } from './test/http'
import { istStartOfToday } from './services/compliance'
import {
  DEFAULT_LADDER, escalationNote, escalationStatus, renderReminderDigest,
} from './services/escalation'
import { ageDaysIST, buildReminderDigests, collectReminderItems } from './services/receiptReminderSweep'

const DAY = 24 * 60 * 60 * 1000
// A fixed "now" at 11:30 IST so anchors of `now - N*DAY` land exactly N whole IST-days back.
const NOW = new Date('2026-07-21T06:00:00.000Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY)

beforeAll(async () => { await connectDB() })

// ── pure escalation policy ───────────────────────────────────────────────────────────────────────────
describe('escalation ladder (pure)', () => {
  it('activates responsible@1, ops@3, plant@5', () => {
    expect(escalationStatus(0).active.map(t => t.minDays)).toEqual([])
    expect(escalationStatus(1).active.map(t => t.minDays)).toEqual([1])
    expect(escalationStatus(3).active.map(t => t.minDays)).toEqual([1, 3])
    expect(escalationStatus(5).active.map(t => t.minDays)).toEqual([1, 3, 5])
  })

  it('warns the owner about the NEXT escalation, then names who it reached', () => {
    // Day 1: not yet escalated, warns about ops in 2 days.
    expect(escalationNote(escalationStatus(1))).toBe('Escalates to the operations manager in 2 days if not actioned.')
    // Day 2: ops escalation is tomorrow.
    expect(escalationNote(escalationStatus(2))).toBe('Escalates to the operations manager tomorrow if not actioned.')
    // Day 3: reached ops, warns about plant in 2 days.
    expect(escalationNote(escalationStatus(3))).toBe('Escalated to operations manager.')
    // Day 5: reached both.
    expect(escalationNote(escalationStatus(5))).toBe('Escalated to operations manager and plant manager.')
  })

  it('renderReminderDigest groups by source, most-overdue first, and carries no ₹', () => {
    const { subject, html, text } = renderReminderDigest('Acme', [
      { title: 'PO 2', sourceLabel: 'Purchase orders awaiting receipt', ageDays: 2, note: 'x' },
      { title: 'PO 9', sourceLabel: 'Purchase orders awaiting receipt', ageDays: 9, note: 'y' },
      { title: 'Lot', sourceLabel: 'Grain lots awaiting inspection', ageDays: 4, note: 'z' },
    ], 'https://mflow.web.app')
    expect(subject).toBe('MFlow · 3 items awaiting action · Acme')
    expect(html.indexOf('PO 9')).toBeLessThan(html.indexOf('PO 2')) // 9d before 2d within the group
    expect(text).not.toMatch(/₹/)
  })
})

// ── age computation ──────────────────────────────────────────────────────────────────────────────────
describe('ageDaysIST', () => {
  it('is 0 for earlier today and N for N days ago', () => {
    expect(ageDaysIST(istStartOfToday(NOW), NOW)).toBe(0)
    expect(ageDaysIST(daysAgo(1), NOW)).toBe(1)
    expect(ageDaysIST(daysAgo(4), NOW)).toBe(4)
  })
})

// ── predicates: which stock shows up ───────────────────────────────────────────────────────────────────
describe('collectReminderItems predicates', () => {
  it('finds unreceived POs, GRN-less challans and uninspected lots — and ignores same-day + resolved', async () => {
    const org = await makeOrg()
    const vendorId = new mongoose.Types.ObjectId()
    const rmId = new mongoose.Types.ObjectId()

    // Two POs: one aged (should fire), one 'received' (must NOT fire — receipt already done).
    await MaterialPO.create({ orgId: org, vendorId, poNumber: 'P-1', kind: 'raw', status: 'approved',
      approvedAt: daysAgo(4), createdBy: 'u1', lines: [{ materialId: rmId, qtyOrdered: 10 }] })
    await MaterialPO.create({ orgId: org, vendorId, poNumber: 'P-2', kind: 'raw', status: 'received',
      approvedAt: daysAgo(4), createdBy: 'u1', lines: [{ materialId: rmId, qtyOrdered: 10 }] })
    // A PO approved today — age 0, filtered out.
    await MaterialPO.create({ orgId: org, vendorId, poNumber: 'P-3', kind: 'raw', status: 'approved',
      approvedAt: NOW, createdBy: 'u1', lines: [{ materialId: rmId, qtyOrdered: 10 }] })

    // Dispatched challan with no GRN → fires. A 'reconciled' one must not.
    await Challan.create({ orgId: org, clientGstin: 'GST1', clientName: 'Client A', challanNo: 'C-1',
      status: 'dispatched', dispatchedBy: 'disp1', dispatchedAt: daysAgo(6), createdBy: 'disp1' })
    await Challan.create({ orgId: org, clientGstin: 'GST1', clientName: 'Client B', challanNo: 'C-2',
      status: 'reconciled', dispatchedBy: 'disp1', dispatchedAt: daysAgo(6), createdBy: 'disp1' })

    // Quarantined (uninspected) lot fires; an 'open' (released) lot does not.
    await GrainLot.create({ orgId: org, rawMaterialId: rmId, lotId: 'GRN-1', qtyReceived: 100,
      status: 'quarantined', receivedBy: 'rcv1', receivedAt: daysAgo(2) })
    await GrainLot.create({ orgId: org, rawMaterialId: rmId, lotId: 'GRN-2', qtyReceived: 100,
      status: 'open', receivedBy: 'rcv1', receivedAt: daysAgo(2), inspectedAt: daysAgo(1), inspectedBy: 'qm1' })

    const items = await collectReminderItems(org, NOW)
    const bySource = (s: string) => items.filter(i => i.source === s)
    expect(bySource('po_unreceived').map(i => i.refId).length).toBe(1)
    expect(bySource('po_unreceived')[0].title).toContain('P-1')
    expect(bySource('challan_no_grn').length).toBe(1)
    expect(bySource('challan_no_grn')[0].ageDays).toBe(6)
    expect(bySource('lot_uninspected').length).toBe(1)
    expect(bySource('lot_uninspected')[0].ageDays).toBe(2)
  })

  it('anchors PO reminders on expected delivery (approval + material lead time), not the PO date', async () => {
    const org = await makeOrg()
    const vendorId = new mongoose.Types.ObjectId()
    const fast = await RawMaterial.create({ orgId: org, name: 'Fast', varietyKey: 'fast', leadTimeDays: 2, createdBy: 'u' })
    const slow = await RawMaterial.create({ orgId: org, name: 'Slow', varietyKey: 'slow', leadTimeDays: 20, createdBy: 'u' })
    // Both approved 10 days ago. Fast (2d lead) → expected 8d ago → overdue by 8. Slow (20d lead) →
    // expected 10d in the future → NOT yet due, so it must not fire despite the old PO date.
    await MaterialPO.create({ orgId: org, vendorId, poNumber: 'FAST', kind: 'raw', status: 'approved',
      approvedAt: daysAgo(10), createdBy: 'u', lines: [{ materialId: fast._id, qtyOrdered: 5 }] })
    await MaterialPO.create({ orgId: org, vendorId, poNumber: 'SLOW', kind: 'raw', status: 'approved',
      approvedAt: daysAgo(10), createdBy: 'u', lines: [{ materialId: slow._id, qtyOrdered: 5 }] })

    const po = (await collectReminderItems(org, NOW)).filter(i => i.source === 'po_unreceived')
    expect(po.length).toBe(1)
    expect(po[0].title).toContain('FAST')
    expect(po[0].ageDays).toBe(8)   // 10 days since approval − 2-day lead
  })
})

// ── recipient routing + digest consolidation ────────────────────────────────────────────────────────
describe('buildReminderDigests routing', () => {
  it('routes owner+managers by age and gives each ONE consolidated digest', async () => {
    const org = await makeOrg()
    await User.create({ orgId: org, firebaseUid: 'inv1', email: 'inv@x.test', displayName: 'Inv', roles: ['inventory_manager'] })
    await User.create({ orgId: org, firebaseUid: 'ops1', email: 'ops@x.test', displayName: 'Ops', roles: ['ops_manager'] })
    await User.create({ orgId: org, firebaseUid: 'pm1', email: 'pm@x.test', displayName: 'PM', roles: ['plant_manager'] })

    // One PO at 4 days (owner=inventory role; ops escalated; plant NOT yet).
    const items = [{
      source: 'po_unreceived' as const, refId: 'x', title: 'Grain PO P-1 · v · not received',
      sourceLabel: 'Purchase orders awaiting receipt', ageDays: 4, responsibleUids: [], responsibleRoles: ['inventory_manager'],
    }]
    const digests = await buildReminderDigests(org, 'Acme', items, NOW)
    const to = digests.map(d => d.to).sort()
    expect(to).toEqual(['inv@x.test', 'ops@x.test'])   // plant not yet in scope at day 4
    const inv = digests.find(d => d.to === 'inv@x.test')!
    expect(inv.text).toContain('Escalated to operations manager.')  // owner sees escalation warning
    const ops = digests.find(d => d.to === 'ops@x.test')!
    expect(ops.text).toContain('Escalated to you · 4 days overdue')
    expect(inv.itemCount).toBe(1)
  })

  it('a person who is both owner and manager gets one line, framed as responsible', async () => {
    const org = await makeOrg()
    // The receiver of the lot is ALSO the plant manager.
    await User.create({ orgId: org, firebaseUid: 'boss', email: 'boss@x.test', displayName: 'Boss', roles: ['plant_manager'] })
    const items = [{
      source: 'lot_uninspected' as const, refId: 'l', title: 'Grain lot GRN-1 · awaiting inspection',
      sourceLabel: 'Grain lots awaiting inspection', ageDays: 6, responsibleUids: ['boss'], responsibleRoles: [],
    }]
    const digests = await buildReminderDigests(org, 'Acme', items, NOW)
    expect(digests.length).toBe(1)
    expect(digests[0].to).toBe('boss@x.test')
    expect(digests[0].itemCount).toBe(1)   // not double-counted despite qualifying twice
    // Framed as owner (escalation note), not as "escalated to you".
    expect(digests[0].text).toContain('Escalated to operations manager and plant manager.')
  })
})

// Sanity: the ladder Tahsin specified is exactly responsible@1 / ops@3 / plant@5.
describe('DEFAULT_LADDER', () => {
  it('matches the agreed timeline', () => {
    expect(DEFAULT_LADDER.map(t => t.minDays)).toEqual([1, 3, 5])
    expect(DEFAULT_LADDER.map(t => (t.audience === 'responsible' ? 'responsible' : t.audience.roles.join(',')))).toEqual(
      ['responsible', 'ops_manager', 'plant_manager'])
  })
})
