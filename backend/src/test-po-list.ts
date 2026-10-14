import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, makeOrg, makePoDraft } from './test/http'

// GET /po/list backs the Sales Orders page (frontend/src/po/PoListPage.tsx). Locks in: (a) the lean +
// projected query returns the same shape the client expects, (b) status grouping still resolves
// 'completed' correctly (the analyzer's new default filter), and (c) the shortLabel join still works.

const ORG = 'org-po-list'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

beforeAll(async () => { await connectDB(); await makeOrg(ORG) })

describe('GET /po/list', () => {
  it('returns lines with joined shortLabel and computed totals, filtered by status group', async () => {
    await ClientSkuMapping.create({
      orgId: ORG, clientSku: 'ATTA-1KG', clientGstin: 'G1', shortLabel: 'ATT1',
      productLabel: 'Sharbati Atta 1kg', productionMode: 'in_house', packForm: 'pouch',
    })
    await makePoDraft(ORG, {
      poNumber: 'PO-DONE', status: 'completed',
      lines: [{ clientSku: 'ATTA-1KG', qty: 10, unitPrice: 50 }],
    })
    await makePoDraft(ORG, { poNumber: 'PO-OPEN', status: 'review', lines: [{ clientSku: 'ATTA-1KG', qty: 5, unitPrice: 50 }] })

    const completed = await as(pm).get('/api/po/list?status=completed')
    expect(completed.status).toBe(200)
    expect(completed.body).toHaveLength(1)
    expect(completed.body[0]).toMatchObject({ poNumber: 'PO-DONE', lineCount: 1, totalUnits: 10, totalRevenue: 500 })
    expect(completed.body[0].lines[0].shortLabel).toBe('ATT1')

    const active = await as(pm).get('/api/po/list?status=active')
    expect(active.status).toBe(200)
    expect(active.body.map((d: any) => d.poNumber)).toEqual(['PO-OPEN'])
  })

  // ₹ is plant_manager-only: other viewers get units + weight, with prices nulled server-side.
  it('redacts unitPrice and totalRevenue for non-plant_manager viewers', async () => {
    const org = 'org-po-list-redact'
    await makeOrg(org)
    await makePoDraft(org, { poNumber: 'PO-R', status: 'review', lines: [{ clientSku: 'X', qty: 4, unitPrice: 25 }] })
    for (const role of ['supervisor', 'ops_manager']) {
      const r = await as({ roles: [role], orgId: org, uid: `uid-${role}` }).get('/api/po/list?status=active')
      expect(r.status).toBe(200)
      expect(r.body[0]).toMatchObject({ poNumber: 'PO-R', totalUnits: 4, totalRevenue: null })
      expect(r.body[0].lines[0].unitPrice).toBeNull()
    }
    const pmView = await as({ roles: ['plant_manager'], orgId: org, uid: 'uid-pm2' }).get('/api/po/list?status=active')
    expect(pmView.body[0]).toMatchObject({ totalRevenue: 100 })
    const floor = await as({ roles: ['packer'], orgId: org, uid: 'uid-pk' }).get('/api/po/list')
    expect(floor.status).toBe(403)
  })
})
