import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import PoDraft from './models/PoDraft'
import GrnReceipt from './models/GrnReceipt'
import { fileGrnDocument } from './services/grnDocument'
import { normalizeParsedGrn } from './services/grnParse'

// "GRNs with no date": one row per GRN (not per line), with its PO and the invoices on that PO to attach it to.
const HP = '29AAACZ8867B1ZW', P1 = '36024410001263', P2 = '52575510001556'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`
const challan = (orgId: string, po: string, inv: string, day: string, units: number) => Challan.create({
  orgId, clientGstin: HP, clientName: 'Zomato Hyperpure Private Limited', poNumbers: [po], status: 'dispatched', gstMode: 'intra', createdBy: 's',
  externalInvoiceNo: inv, dispatchedAt: new Date(`${day}T10:00:00+05:30`),
  lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'A1', dispatchedUnits: units, unitSellPrice: 100, gstRate: 5 }],
})
// The pre-fix Hyperpure email GRN: Excel lines, a PO, no invoice number, no date.
const emailGrn = async (orgId: string, po: string, hash: string, qty: number[]) => {
  const parsed = normalizeParsedGrn({ poNumber: po, client: { name: null, gstin: HP }, lines: qty.map((q, i) => ({ clientSku: i ? 'A2' : 'A1', receivedQty: q, unitRate: 100, gstRate: 5 })) })
  const r = await fileGrnDocument({ orgId, parsed, fileHash: hash.padEnd(64, '0'), source: 'inbound_email', sourceEmailId: `em_${hash}`, uploadedBy: 'inbound-email', poNumber: po })
  if (!r.ok) throw new Error(r.error)
}

describe('B2B Billing: undated GRNs, per GRN, with attribution', () => {
  beforeAll(async () => { await connectDB() })

  test('lists each GRN once with its PO + invoice choices; attach dates it, files it against the PO; Set date keeps it its own row', async () => {
    const o = await makeOrg()
    await PoDraft.create({ orgId: o, poNumber: P1, clientName: 'Zomato Hyperpure Private Limited', clientGstin: HP, createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-10-16'),
      sourcePos: [{ poNumber: P1, clientGstin: HP, lines: [{ clientSku: 'A1', qty: 10, unitPrice: 100, gstRate: 5 }, { clientSku: 'A2', qty: 5, unitPrice: 100, gstRate: 5 }] }] })
    const a = await challan(o, P1, 'MS001250', '2026-10-15', 10)
    await challan(o, P1, 'MS001251', '2026-10-16', 4)
    await emailGrn(o, P1, 'a1', [10, 0])     // 2 lines → one row, not two
    await emailGrn(o, P2, 'b2', [3])          // PO with no dispatch in MFlow

    const reg = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body
    expect(reg.undated).toHaveLength(3)
    expect(reg.undatedGrns.map((g: any) => [g.poNumber, g.lines, g.units, g.value])).toEqual([[P1, 2, 10, 1050], [P2, 1, 3, 315]])
    const g1 = reg.undatedGrns[0]
    expect(g1.targets.map((t: any) => [t.invoiceNo, t.date, t.value, t.hasGrn])).toEqual([['MS001250', '2026-10-15', 1050, false], ['MS001251', '2026-10-16', 420, false]])
    expect(reg.undatedGrns[1].targets).toEqual([])

    // Attach to MS001250: off the undated list, the row is received, and the GRN is now filed against the PO.
    const r = await as(pm(o)).post('/api/billing/attach-grn').send({ fileHash: g1.fileHash, challanIds: g1.targets[0].ids, confirm: true })
    expect(r.body).toMatchObject({ ok: true, alreadyInMflow: true, reconciled: 'committed' })
    expect(await GrnReceipt.countDocuments({ orgId: o, poNumber: P1 })).toBe(1)
    const after = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body
    expect(after.undatedGrns.map((g: any) => g.poNumber)).toEqual([P2])
    expect(after.rows.find((x: any) => x.invoiceNo === 'MS001250')).toMatchObject({ status: 'received', grnValue: 1050, challanIds: [String(a._id)] })

    // The other: no invoice on its PO yet — date it, and it shows as its own row in that period.
    const d = await as(pm(o)).post('/api/billing/grn-date').send({ grnDocId: after.undatedGrns[0].grnDocId, date: '2026-10-16' })
    expect(d.body).toEqual({ ok: true })
    expect((await as(pm(o)).post('/api/billing/grn-date').send({ grnDocId: after.undatedGrns[0].grnDocId, date: '2026-10-17' })).status).toBe(409)   // never overwrites
    const last = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body
    expect(last.undatedGrns).toEqual([])
    expect(last.rows.find((x: any) => x.poNumbers.includes(P2))).toMatchObject({ date: '2026-10-16', grnValue: 315, challanIds: [] })

    // A target that already has a GRN says so.
    await emailGrn(o, P1, 'c3', [4])
    const t = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.undatedGrns[0].targets
    expect(t.map((x: any) => [x.invoiceNo, x.hasGrn])).toEqual([['MS001250', true], ['MS001251', false]])
  })

  test('Set date: plant manager only, valid input', async () => {
    const o = await makeOrg()
    expect((await as({ roles: ['dispatcher'], orgId: o }).post('/api/billing/grn-date').send({ grnDocId: String(new mongoose.Types.ObjectId()), date: '2026-10-16' })).status).toBe(403)
    expect((await as(pm(o)).post('/api/billing/grn-date').send({ grnDocId: 'x', date: '2026-10-16' })).status).toBe(400)
  })
})
