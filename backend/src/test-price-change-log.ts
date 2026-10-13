import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ClientSkuMapping from './models/ClientSkuMapping'
import PriceChange from './models/PriceChange'
import PoDraft from './models/PoDraft'

const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org, uid: 'u-mgr' })
const GST = 'G-PC'

// Every move of a master price leaves a row saying what it was, what it became, who moved it and why.
// An audit trail, not effective dating: the price that applied to a real transaction is already frozen
// on the PO line and challan line that used it, and a second date-aware history could only disagree
// with those.
const mkSku = (org: string, nlc: number | null = 100) => ClientSkuMapping.create({
  orgId: org, clientGstin: GST, clientSku: 'S1', clientName: 'Acme', productLabel: 'Sharbati 1kg',
  nlc, mrp: 150, sellingPrice: 120, gstRate: 5, status: 'confirmed',
})

describe('price change log', () => {
  beforeAll(async () => { await connectDB() })

  it('records accepting a PO price, with what it replaced', async () => {
    const org = await makeOrg()
    const m = await mkSku(org, 100)
    await PoDraft.create({ orgId: org, poNumber: 'PO-PC1', clientGstin: GST, clientName: 'Acme', status: 'created',
      createdBy: 'seed', sourcePos: [{ poNumber: 'PO-PC1', clientGstin: GST, lines: [{ clientSku: 'S1', qty: 10, unitPrice: 85 }] }] })

    const res = await as(mgr(org)).post('/api/price-discrepancies/resolve')
      .send({ clientGstin: GST, clientSku: 'S1', action: 'accept_po', poPrice: 85, poNumber: 'PO-PC1' })
    expect(res.status).toBe(200)

    const rows = await PriceChange.find({ orgId: org }).lean() as any[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ field: 'nlc', oldPrice: 100, newPrice: 85, reason: 'po_discrepancy', poNumber: 'PO-PC1', changedBy: 'u-mgr' })
    expect((await ClientSkuMapping.findById(m._id))!.get('nlc')).toBe(85)
  })

  it('records a manual edit on the catalogue too — otherwise the trail has a hole', async () => {
    const org = await makeOrg()
    const m = await mkSku(org, 100)
    const res = await as(mgr(org)).patch(`/api/sku-catalog/${m._id}`).send({ nlc: 93.5 })
    expect(res.status).toBe(200)
    const rows = await PriceChange.find({ orgId: org }).lean() as any[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ field: 'nlc', oldPrice: 100, newPrice: 93.5, reason: 'manual' })
  })

  it('logs each price field that moved, and nothing that did not', async () => {
    const org = await makeOrg()
    const m = await mkSku(org, 100)
    await as(mgr(org)).patch(`/api/sku-catalog/${m._id}`).send({ nlc: 110, mrp: 150, sellingPrice: 130 })
    const rows = await PriceChange.find({ orgId: org }).lean() as any[]
    expect(rows.map(r => r.field).sort()).toEqual(['nlc', 'sellingPrice'])   // mrp was already 150
  })

  it('records a first-ever price and a cleared one honestly as null', async () => {
    const org = await makeOrg()
    const m = await mkSku(org, null)
    await as(mgr(org)).patch(`/api/sku-catalog/${m._id}`).send({ nlc: 70 })
    await as(mgr(org)).patch(`/api/sku-catalog/${m._id}`).send({ nlc: '' })
    const rows = await PriceChange.find({ orgId: org, field: 'nlc' }).sort({ createdAt: 1 }).lean() as any[]
    expect(rows.map(r => [r.oldPrice, r.newPrice])).toEqual([[null, 70], [70, null]])
  })

  it('serves one SKU history newest-first, and refuses a non-manager', async () => {
    const org = await makeOrg()
    const m = await mkSku(org, 100)
    await as(mgr(org)).patch(`/api/sku-catalog/${m._id}`).send({ nlc: 90 })
    await as(mgr(org)).patch(`/api/sku-catalog/${m._id}`).send({ nlc: 80 })

    const res = await as(mgr(org)).get(`/api/price-discrepancies/history?clientGstin=${GST}&clientSku=S1`)
    expect(res.status).toBe(200)
    expect(res.body.rows.map((r: any) => r.newPrice)).toEqual([80, 90])

    const sup = await as({ roles: ['supervisor'], orgId: org, uid: 'u-sup' })
      .get(`/api/price-discrepancies/history?clientGstin=${GST}&clientSku=S1`)
    expect(sup.status).toBe(403)   // settling prices is a manager's call
  })
})
