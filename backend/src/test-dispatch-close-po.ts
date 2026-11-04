import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('POST /api/challans/close-po', () => {
  beforeAll(async () => { await connectDB() })
  it('closes an open member PO (snapshot, job untouched), rejects a second close', async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-C', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-C', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-C', clientGstin: 'G1', status: 'completed', packedUnits: 100, dispatchState: 'partially_dispatched', sourceAllocations: [{ poNumber: 'PO-C', clientGstin: 'G1', units: 100 }] })
    await draft.updateOne({ createdJobIds: [job._id] })
    const ok = await as(op(org)).post('/api/challans/close-po').send({ poNumber: 'PO-C', clientGstin: 'G1', reason: 'Client cancelled — the balance' })
    expect(ok.status).toBe(200)
    const snap = await PoCloseout.findOne({ orgId: org, poNumber: 'PO-C' })
    expect(snap).not.toBeNull()
    expect(snap!.get('closeNote')).toBe('Client cancelled — the balance')
    expect(snap!.get('reasonCode')).toBe('client_cancelled')
    expect((await ProductionJob.findById(job._id))!.get('status')).toBe('completed')
    const again = await as(op(org)).post('/api/challans/close-po').send({ poNumber: 'PO-C', clientGstin: 'G1', reason: 'Client cancelled' })
    expect(again.status).toBe(409); expect(again.body.error).toBe('po_closed')
  })

  it('rejects a manual close with no reason', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-NR', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-NR', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
    const noReason = await as(op(org)).post('/api/challans/close-po').send({ poNumber: 'PO-NR', clientGstin: 'G1' })
    expect(noReason.status).toBe(400); expect(noReason.body.error).toBe('reason_required')
    const blankReason = await as(op(org)).post('/api/challans/close-po').send({ poNumber: 'PO-NR', clientGstin: 'G1', reason: '   ' })
    expect(blankReason.status).toBe(400); expect(blankReason.body.error).toBe('reason_required')
    // Only the fixed reasons (an optional " — note" after one): free text and the retired "Shipped short" are refused.
    for (const reason of ['retry', 'Shipped short — balance not needed']) {
      const bad = await as(op(org)).post('/api/challans/close-po').send({ poNumber: 'PO-NR', clientGstin: 'G1', reason })
      expect(bad.status).toBe(400); expect(bad.body.error).toBe('invalid_reason')
    }
    expect(await PoCloseout.findOne({ orgId: org, poNumber: 'PO-NR' })).toBeNull()
  })
})
