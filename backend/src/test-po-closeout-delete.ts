import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import mongoose from 'mongoose'

const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('DELETE /api/po/:id refuses when dispatch history exists', () => {
  beforeAll(async () => { await connectDB() })

  it('blocks delete (even with force) when a dispatched challan exists for the PO', async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-H', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [],
      sourcePos: [{ poNumber: 'PO-H', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
    await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-H'], status: 'dispatched', createdBy: 'seed',
      lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
    const res = await as(mgr(org)).delete(`/api/po/${draft._id}`).send({ force: true })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('dispatch_history_exists')
    expect(await PoDraft.findById(draft._id)).not.toBeNull()   // still there
  })
})
