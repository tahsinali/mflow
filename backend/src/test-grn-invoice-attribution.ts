import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import SystemFlag from './models/SystemFlag'
import { commitGrn, removeGrnDoc } from './services/grnReceipt'
import { allocateReceived, decideAttribution, isPlaceholderInvoiceNo, type CandidateChallan } from './services/invoiceAttribution'

const GSTIN = '29AAGCF0834Q1Z4'
const cand = (challanId: string, inv: string | null, units: Record<string, number>): CandidateChallan =>
  ({ challanId, externalInvoiceNo: inv, units: new Map(Object.entries(units)) })
const up = (invs: string[], lines: Record<string, number>) =>
  ({ parsedInvoiceNos: invs, lines: Object.entries(lines).map(([clientSku, receivedQty]) => ({ clientSku, receivedQty })) })

describe('decideAttribution (pure)', () => {
  test('placeholders: blank and GRNDISP-* only', () => {
    expect(isPlaceholderInvoiceNo(null)).toBe(true)
    expect(isPlaceholderInvoiceNo('  ')).toBe(true)
    expect(isPlaceholderInvoiceNo('GRNDISP-PO1')).toBe(true)
    expect(isPlaceholderInvoiceNo('MS/0412')).toBe(false)
  })

  test('exact invoice number match wins, regardless of quantities', () => {
    const d = decideAttribution(up(['ms-0412'], { S1: 3 }), [cand('a', 'MS/0411', { S1: 3 }), cand('b', 'MS/0412', { S1: 10 })], new Set())
    expect(d).toEqual({ kind: 'attach', challanIds: ['b'], matchedBy: 'invoice_no' })
  })

  test('batch-typed challan field and a misread O still match (real prod shapes)', () => {
    const cands = [cand('a', 'ms0619 ms0620 ms0621 ms0622 ms0623', { S1: 5 }), cand('b', 'MS0618', { S1: 5 })]
    expect(decideAttribution(up(['MSO620'], { S1: 5 }), cands, new Set())).toEqual({ kind: 'attach', challanIds: ['a'], matchedBy: 'invoice_no' })
    expect(decideAttribution(up(['MAO648'], { S1: 5 }), cands, new Set())).toEqual({ kind: 'unallocated', note: 'invoice_mismatch' })
  })

  test('a GRN citing two invoices receipts both dispatches (Noice shape)', () => {
    const cands = [cand('a', 'MS/1', { '783207': 10, '951845': 5 }), cand('b', 'MS/2', { '846391': 8 })]
    expect(decideAttribution(up(['MS/1', 'MS/2'], { '783207': 10, '846391': 8, '951845': 5 }), cands, new Set()))
      .toEqual({ kind: 'attach', challanIds: ['a', 'b'], matchedBy: 'invoice_no' })
  })

  test('invoice number not on the PO + one placeholder → attach and write back', () => {
    const d = decideAttribution(up(['MS/0413'], { S1: 5 }), [cand('a', 'MS/0412', { S1: 10 }), cand('b', null, { S1: 5 })], new Set())
    expect(d).toEqual({ kind: 'attach', challanIds: ['b'], matchedBy: 'invoice_no', writeBack: { challanId: 'b', from: null, to: 'MS/0413' } })
  })

  test('several placeholders → the clear qty fit gets the number; a tie is a mismatch', () => {
    expect(decideAttribution(up(['MS/0413'], { S1: 5 }), [cand('a', null, { S1: 10 }), cand('b', 'GRNDISP-PO1', { S1: 5 })], new Set()))
      .toEqual({ kind: 'attach', challanIds: ['b'], matchedBy: 'invoice_no', writeBack: { challanId: 'b', from: 'GRNDISP-PO1', to: 'MS/0413' } })
    expect(decideAttribution(up(['MS/0413'], { S1: 5 }), [cand('a', null, { S1: 5 }), cand('b', '', { S1: 5 })], new Set()))
      .toEqual({ kind: 'unallocated', note: 'invoice_mismatch' })
  })

  test('conflicts with real numbers and no placeholder → mismatch; two unknown numbers never write back', () => {
    expect(decideAttribution(up(['MS/0999'], { S1: 5 }), [cand('a', 'MS/0412', { S1: 5 })], new Set()))
      .toEqual({ kind: 'unallocated', note: 'invoice_mismatch' })
    expect(decideAttribution(up(['MS/8', 'MS/9'], { S1: 5 }), [cand('a', null, { S1: 5 })], new Set()))
      .toEqual({ kind: 'unallocated', note: 'invoice_mismatch' })
  })

  test('no invoice number: qty fit among unclaimed challans, tie → ambiguous', () => {
    const cands = [cand('a', 'MS/1', { S1: 10 }), cand('b', 'MS/2', { S1: 6 })]
    expect(decideAttribution(up([], { S1: 6 }), cands, new Set())).toEqual({ kind: 'attach', challanIds: ['b'], matchedBy: 'qty_fit' })
    expect(decideAttribution(up([], { S1: 6 }), cands, new Set(['b']))).toEqual({ kind: 'attach', challanIds: ['a'], matchedBy: 'qty_fit' })
    expect(decideAttribution(up([], { S1: 8 }), cands, new Set())).toEqual({ kind: 'unallocated', note: 'ambiguous' })
  })

  test('no invoice number, only one dispatch on the PO → every GRN copy lands on it (FirstClub shape)', () => {
    const only = [cand('a', 'MS/1', { S1: 10 })]
    expect(decideAttribution(up([], { S1: 4 }), only, new Set(['a']))).toEqual({ kind: 'attach', challanIds: ['a'], matchedBy: 'qty_fit' })
    expect(decideAttribution(up([], { S1: 4, S9: 1 }), only, new Set())).toEqual({ kind: 'attach', challanIds: ['a'], matchedBy: 'qty_fit' })
    expect(decideAttribution(up([], { S9: 1 }), only, new Set())).toEqual({ kind: 'unallocated', note: 'ambiguous' })
  })

  test('no invoice number, GRN spans dispatches no single one holds → pinned to the covering set', () => {
    const cands = [cand('a', 'MS/1', { '783207': 10, '951845': 5 }), cand('b', 'MS/2', { '846391': 8 }), cand('c', 'MS/3', { '999999': 1 })]
    expect(decideAttribution(up([], { '783207': 10, '846391': 8, '951845': 5 }), cands, new Set()))
      .toEqual({ kind: 'attach', challanIds: ['a', 'b'], matchedBy: 'qty_fit' })
  })

  test('PO lines received 0 (never delivered) don\'t rule a dispatch out (Blinkit PO 49990010133782)', () => {
    const cands = [cand('a', 'MS001349', { '10268013': 20, '10322834': 12 }), cand('b', 'MS001350', { '10268131': 17 })]
    expect(decideAttribution(up([], { '10268013': 20, '10322834': 12, '10268131': 17, '10323575': 0, '10226881': 0 }), cands, new Set()))
      .toEqual({ kind: 'attach', challanIds: ['a', 'b'], matchedBy: 'qty_fit' })
    expect(decideAttribution(up([], { '10268131': 17, '10323575': 0 }), cands, new Set()))
      .toEqual({ kind: 'attach', challanIds: ['b'], matchedBy: 'qty_fit' })
  })

  test('nothing dispatched yet → no_dispatch', () => {
    expect(decideAttribution(up(['MS/1'], { S1: 5 }), [], new Set())).toEqual({ kind: 'unallocated', note: 'no_dispatch' })
  })

  test('allocateReceived: fills dispatches in order, excess to the last carrier', () => {
    const split = allocateReceived([{ clientSku: 'S1', receivedQty: 12 }, { clientSku: 'S2', receivedQty: 3 }],
      [{ challanId: 'a', units: new Map([['S1', 5]]) }, { challanId: 'b', units: new Map([['S1', 5], ['S2', 3]]) }])
    expect([...split.get('a')!]).toEqual([['S1', 5]])
    expect([...split.get('b')!]).toEqual([['S1', 7], ['S2', 3]])
  })
})

describe('commitGrn attribution (integration)', () => {
  let n = 0
  const org = () => `inv-attr-${Date.now()}-${n++}`
  const challan = (orgId: string, po: string, inv: string | null, units: number, at: string) => Challan.create({
    orgId, clientGstin: GSTIN, clientName: 'Firstclub', poNumbers: [po], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    externalInvoiceNo: inv ?? undefined, dispatchedAt: new Date(at),
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: units, unitSellPrice: 100, gstRate: 5 }],
  })
  const grn = (orgId: string, po: string, hash: string, inv: string | null, qty: number) =>
    commitGrn(orgId, po, GSTIN, { uploadedBy: 'u', fileHash: hash, parsedPoNumber: po, parsedInvoiceNos: inv ? [inv] : [], parsedLines: [{ clientSku: 'S1', receivedQty: qty }] })
  const uploads = async (orgId: string, po: string) => ((await GrnReceipt.findOne({ orgId, poNumber: po }).lean()) as any).grns as any[]

  beforeAll(async () => { await connectDB() })

  test('one PO, two dispatches, two GRNs → each pinned to its own invoice', async () => {
    const o = org()
    const c1 = await challan(o, 'PO1', 'MS/0411', 10, '2026-09-02')
    const c2 = await challan(o, 'PO1', 'MS/0412', 6, '2026-09-09')
    expect((await grn(o, 'PO1', 'h2', 'MS-0412', 6)).ok).toBe(true)
    expect((await grn(o, 'PO1', 'h1', 'MS/0411', 9)).ok).toBe(true)
    const g = await uploads(o, 'PO1')
    expect(String(g.find(x => x.fileHash === 'h1').challanIds[0])).toBe(String(c1._id))
    expect(String(g.find(x => x.fileHash === 'h2').challanIds[0])).toBe(String(c2._id))
    expect(g.every(x => x.matchedBy === 'invoice_no')).toBe(true)
  })

  test('placeholder challan takes the GRN invoice number (audited), GRNDISP guard still holds', async () => {
    const o = org()
    const c = await challan(o, 'PO1', 'GRNDISP-PO1', 5, '2026-09-02')
    await Challan.updateOne({ _id: c._id }, { $set: { challanNo: 'GRNDISP-PO1' } })
    await grn(o, 'PO1', 'h1', 'MS/0500', 5)
    const after = await Challan.findById(c._id).lean() as any
    expect(after.externalInvoiceNo).toBe('MS/0500')
    expect(after.invoiceNoSource).toBe('grn')
    expect(after.invoiceNoSetBy).toBe('grn-attribution')
    expect(after.challanNo).toBe('GRNDISP-PO1')   // recognition's idempotency key survives
    expect((await uploads(o, 'PO1'))[0].matchedBy).toBe('invoice_no')
  })

  test('real number conflict → nothing overwritten, one open flag (deduped), resolved when the GRN is removed', async () => {
    const o = org()
    const c = await challan(o, 'PO1', 'MS/0412', 5, '2026-09-02')
    await grn(o, 'PO1', 'h1', 'MS/0999', 5)
    expect((await Challan.findById(c._id).lean() as any).externalInvoiceNo).toBe('MS/0412')
    const g = (await uploads(o, 'PO1'))[0]
    expect(g.challanIds).toEqual([])
    expect(g.attributionNote).toBe('invoice_mismatch')
    const flags = await SystemFlag.find({ orgId: o, type: 'grn_invoice_mismatch', status: 'open' }).lean() as any[]
    expect(flags).toHaveLength(1)
    expect(flags[0].payload.parsedInvoiceNos).toEqual(['MS/0999'])
    expect(flags[0].audience).toEqual(['plant_manager'])

    // A later recompute (another GRN on the PO) must not raise a second flag for the same document.
    await challan(o, 'PO1', 'MS/0413', 3, '2026-09-05')
    await grn(o, 'PO1', 'h2', 'MS/0413', 3)
    expect(await SystemFlag.countDocuments({ orgId: o, type: 'grn_invoice_mismatch', status: 'open' })).toBe(1)

    const receipt = await GrnReceipt.findOne({ orgId: o, poNumber: 'PO1' }).lean() as any
    await removeGrnDoc(o, String(receipt._id), 'h1')
    expect(await SystemFlag.countDocuments({ orgId: o, type: 'grn_invoice_mismatch', status: 'open' })).toBe(0)
  })

  test('write-back refused when another challan already carries the number → flag, no write', async () => {
    const o = org()
    await challan(o, 'PO2', 'MS/0700', 5, '2026-09-01')
    const c = await challan(o, 'PO1', null, 5, '2026-09-02')
    await grn(o, 'PO1', 'h1', 'MS/0700', 5)
    expect((await Challan.findById(c._id).lean() as any).externalInvoiceNo ?? null).toBeNull()
    const flag = await SystemFlag.findOne({ orgId: o, type: 'grn_invoice_mismatch' }).lean() as any
    expect(flag.payload.reason).toBe('duplicate')
  })

  test('GRN filed before its dispatch is keyed → attributed once the dispatch lands', async () => {
    const o = org()
    await grn(o, 'PO1', 'h1', 'MS/0800', 5)
    expect((await uploads(o, 'PO1'))[0].attributionNote).toBe('no_dispatch')
    const c = await challan(o, 'PO1', 'MS/0800', 5, '2026-09-03')
    const { reReconcilePoGrn } = await import('./services/grnReceipt')
    await reReconcilePoGrn(o, 'PO1', GSTIN)
    const g = (await uploads(o, 'PO1'))[0]
    expect(g.challanIds.map(String)).toEqual([String(c._id)])
    expect(g.attributionNote).toBeNull()
  })
})
