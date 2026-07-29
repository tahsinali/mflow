import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { as, makeOrg, makeRawMaterial, makeMaterialPo } from './test/http'

// Intermediate-goods PO receipts must land QUARANTINED (HACCP incoming-goods hold), the same as raw
// grain and vendor-invoice intake — bought-in food ingredients (flour, additives) clear an incoming
// inspection before use. A quarantined lot writes NO receipt ledger row, so it is not available on-hand
// until the QM releases it via /quality/inspection. Regression guard for the intermediate-receive gap
// that let bought-in flour skip QC entirely.

let orgId: string
const inv = () => as({ roles: ['inventory_manager'], orgId })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function approvedIntermediatePo() {
  // A bought-in intermediate good (category !== 'grain') — e.g. white-label sharbati flour.
  const mat = await makeRawMaterial(orgId, { name: 'Sharbati Flour (bought-in)', varietyKey: 'sharbati', category: 'other' })
  const po = await makeMaterialPo(orgId, {
    kind: 'intermediate', status: 'approved',
    lines: [{ materialId: mat._id, qtyOrdered: 500, estUnitCost: 30 }],
  })
  return { mat, po }
}

test('intermediate PO receive quarantines the lot and writes no ledger row until released', async () => {
  const { po } = await approvedIntermediatePo()
  const res = await inv().post(`/api/intermediate-materials/po/${po._id}/receive`)
    .send({ received: [{ index: 0, qty: 500 }], receiptPhoto: 'https://storage.googleapis.com/mflow/receipts/x.jpg' })
  expect(res.status).toBe(200)

  const lots = await GrainLot.find({ orgId }).lean()
  expect(lots).toHaveLength(1)
  expect(lots[0].status).toBe('quarantined')
  expect(lots[0].qtyReceived).toBe(500)

  // Quarantined stock is held: no receipt ledger row → not available on-hand.
  const ledger = await RawMaterialLedger.find({ orgId, lotId: lots[0].lotId }).lean()
  expect(ledger).toHaveLength(0)
})

test('the quarantined intermediate lot surfaces on the incoming-goods QC queue', async () => {
  await approvedIntermediatePo().then(({ po }) =>
    inv().post(`/api/intermediate-materials/po/${po._id}/receive`)
      .send({ received: [{ index: 0, qty: 500 }], receiptPhoto: 'https://storage.googleapis.com/mflow/receipts/x.jpg' }))

  // The QC queue reads lots with status=quarantined, no category filter — so a category:'other'
  // intermediate good appears alongside grain.
  const q = await inv().get('/api/raw-materials/lots?status=quarantined')
  expect(q.status).toBe(200)
  const ids = (q.body.items as any[]).map(i => i.lotId)
  expect(ids).toHaveLength(1)
  expect((q.body.items as any[])[0].category).toBe('other')
})
