import { beforeAll, describe, expect, it, vi } from 'vitest'

// A hand re-upload of a PO that already sits inside an open multi-PO Sales Order must not make a second
// Sales Order (2026-10-18: Hyperpure 41693910007796), and a forced re-upload must not wipe that run.
vi.mock('./services/poParse', () => ({
  parsePoPdf: vi.fn(async () => ({
    poNumber: 'P-2', clientName: 'Hyperpure', clientGstin: '29AAAAA2222A1Z5', dispatchDate: null,
    lines: [{ clientSku: 'S1', description: 'Atta 1kg', qty: 9, unitPrice: 50, hsn: '1101', gstRate: 5 }],
  })),
}))

import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import { as, makeOrg } from './test/http'

const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const seedRun = (org: string, status: 'review' | 'discarded') => PoDraft.create({
  orgId: org, poNumber: 'P-1 + P-2 + P-3', clientName: 'Hyperpure', clientGstin: '29AAAAA2222A1Z5', createdBy: 'seed', status,
  sourcePos: ['P-1', 'P-2', 'P-3'].map(p => ({ poNumber: p, clientGstin: '29AAAAA2222A1Z5', lines: [{ clientSku: 'S1', qty: 9 }] })),
})

describe('PO upload — a PO already inside a multi-PO Sales Order', () => {
  beforeAll(async () => { await connectDB() })

  it('returns the existing Sales Order instead of creating a second one', async () => {
    const org = await makeOrg()
    const run = await seedRun(org, 'review')
    const res = await as(mgr(org)).post('/api/po/upload').send({ dataBase64: Buffer.from('pdf-a').toString('base64') })
    expect(res.status).toBe(200)
    expect(String(res.body._id)).toBe(String(run._id))
    expect(await PoDraft.countDocuments({ orgId: org })).toBe(1)
  })

  it('a forced re-upload refuses to replace a Sales Order that holds other POs', async () => {
    const org = await makeOrg()
    await seedRun(org, 'review')
    const res = await as(mgr(org)).post('/api/po/upload').send({ dataBase64: Buffer.from('pdf-b').toString('base64'), force: true })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('in_multi_po_run')
    expect(await PoDraft.countDocuments({ orgId: org, poNumber: 'P-1 + P-2 + P-3' })).toBe(1)
  })

  it('a discarded Sales Order does not block a fresh upload', async () => {
    const org = await makeOrg()
    await seedRun(org, 'discarded')
    const res = await as(mgr(org)).post('/api/po/upload').send({ dataBase64: Buffer.from('pdf-c').toString('base64') })
    expect(res.status).toBe(200)
    expect(await PoDraft.countDocuments({ orgId: org, status: { $ne: 'discarded' } })).toBe(1)
  })
})
