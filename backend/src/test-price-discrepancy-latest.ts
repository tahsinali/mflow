import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import ClientSkuMapping from './models/ClientSkuMapping'
import PoDraft from './models/PoDraft'
import { listPriceDiscrepancies } from './services/priceDiscrepancies'

const GST = 'G-PD'

// Open POs quoting two different prices for one SKU used to make the row circular: adopt either price
// and the PO at the other one was flagged. Only the latest quote is compared now.
describe('price discrepancy compares the latest quote only', () => {
  beforeAll(async () => { await connectDB() })

  async function seed(nlc: number) {
    const org = await makeOrg()
    await ClientSkuMapping.create({ orgId: org, clientGstin: GST, clientSku: 'S1', clientName: 'Acme',
      productLabel: 'Chili', nlc, status: 'confirmed' })
    const po = (n: string, price: number, at: string) => PoDraft.create({ orgId: org, poNumber: n, clientGstin: GST,
      clientName: 'Acme', status: 'created', createdBy: 'seed', createdAt: new Date(at),
      sourcePos: [{ poNumber: n, clientGstin: GST, lines: [{ clientSku: 'S1', qty: 10, unitPrice: price }] }] })
    await po('PO-OLD', 59.05, '2026-10-01')
    await po('PO-NEW1', 50.57, '2026-10-10')
    await po('PO-NEW2', 50.57, '2026-10-12')
    return org
  }

  it('no row once the master matches the latest price, even with an older PO at the old price', async () => {
    expect(await listPriceDiscrepancies(await seed(50.57))).toEqual([])
  })

  it('flags the latest price (not the older one) when the master holds the old price', async () => {
    const rows = await listPriceDiscrepancies(await seed(59.05))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ masterPrice: 59.05, poPrice: 50.57, poNumbers: ['PO-NEW2', 'PO-NEW1'] })
  })
})
