// Task 5: dispatching an outsourced job FIFO-draws white-label FG stock for the same SKU.
import { beforeAll, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import SystemFlag from './models/SystemFlag'
import { recordWhiteLabelReceipt, recordDispatch } from './services/finishedGoods'
import { makeJob } from './test/http'

const ORG = 'org-wl-dispatch'
beforeAll(async () => { await connectDB() })

it('an outsourced dispatch FIFO-draws white-label FG stock for the SKU', async () => {
  const lot = await recordWhiteLabelReceipt(ORG, { clientSku: 'MK-200', productLabel: 'Makhana', qty: 1000, batchCode: 'VEND-MK-1' }, 'seed')
  const job = await makeJob(ORG, { productionMode: 'outsourced', clientSku: 'MK-200' })
  await recordDispatch(ORG, String(job._id), 200, undefined as any, 'seed')
  const onHand = (await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot._id }).lean()).reduce((s, r) => s + (r.delta as number), 0)
  expect(onHand).toBe(800) // 1000 received − 200 dispatched
})

it('outsourced dispatch FIFO exhausts older lots first, then draws from newer', async () => {
  const ORG2 = 'org-wl-dispatch-fifo'
  const older = await recordWhiteLabelReceipt(ORG2, { clientSku: 'MK-500', productLabel: 'Makhana 500g', qty: 300, batchCode: 'VEND-MK-OLD', receivedAt: new Date('2026-01-01') }, 'seed')
  const newer = await recordWhiteLabelReceipt(ORG2, { clientSku: 'MK-500', productLabel: 'Makhana 500g', qty: 500, batchCode: 'VEND-MK-NEW', receivedAt: new Date('2026-02-01') }, 'seed')
  const job = await makeJob(ORG2, { productionMode: 'outsourced', clientSku: 'MK-500' })
  // Dispatch 400: should fully drain the older lot (300) + take 100 from the newer (500)
  await recordDispatch(ORG2, String(job._id), 400, undefined as any, 'seed')
  const olderOnHand = (await FinishedGoodsLedger.find({ orgId: ORG2, lotId: older._id }).lean()).reduce((s, r) => s + (r.delta as number), 0)
  const newerOnHand = (await FinishedGoodsLedger.find({ orgId: ORG2, lotId: newer._id }).lean()).reduce((s, r) => s + (r.delta as number), 0)
  expect(olderOnHand).toBe(0)   // 300 received − 300 taken
  expect(newerOnHand).toBe(400) // 500 received − 100 taken
})

it('outsourced dispatch never goes negative — a shortfall against EXISTING lots is capped + flagged, not over-drawn', async () => {
  const ORG5 = 'org-wl-dispatch-shortfall'
  const lot = await recordWhiteLabelReceipt(ORG5, { clientSku: 'MK-800', productLabel: 'Makhana', qty: 100, batchCode: 'VEND-MK-SHORT' }, 'seed')
  const job = await makeJob(ORG5, { productionMode: 'outsourced', clientSku: 'MK-800' })
  // Dispatch 150 against only 100 received — the old code let the last lot absorb the full 150,
  // driving it to -50 with NO flag. It must now stop at 0 and flag the 50-unit shortfall instead.
  await recordDispatch(ORG5, String(job._id), 150, undefined as any, 'seed')
  const onHand = (await FinishedGoodsLedger.find({ orgId: ORG5, lotId: lot._id }).lean()).reduce((s, r) => s + (r.delta as number), 0)
  expect(onHand).toBe(0)   // capped at 0, never negative
  const flag = await SystemFlag.findOne({ orgId: ORG5, type: 'fg_dispatch_no_stock' }).lean()
  expect(flag).not.toBeNull()
  expect((flag!.payload as any).uncovered).toBe(50)
})

it('outsourced dispatch with no white-label stock emits fg_dispatch_no_stock flag and writes no ledger row', async () => {
  const ORG4 = 'org-wl-dispatch-nostock'
  const job = await makeJob(ORG4, { productionMode: 'outsourced', clientSku: 'MISSING-SKU' })
  // No white-label lot received for MISSING-SKU in ORG4
  await recordDispatch(ORG4, String(job._id), 50, undefined as any, 'seed')
  // (a) a critical fg_dispatch_no_stock flag must exist
  const flag = await SystemFlag.findOne({ orgId: ORG4, type: 'fg_dispatch_no_stock' }).lean()
  expect(flag).not.toBeNull()
  expect(flag!.severity).toBe('critical')
  expect((flag!.payload as any).uncovered).toBe(50)
  // (b) no dispatched ledger row for this job
  const dispatched = await FinishedGoodsLedger.findOne({ orgId: ORG4, jobId: job._id, reason: 'dispatched' }).lean()
  expect(dispatched).toBeNull()
})

it('production job dispatch (in_house) is unchanged — draws from job lot', async () => {
  const ORG3 = 'org-wl-dispatch-inhouse'
  const { recordProduction } = await import('./services/finishedGoods')
  const job = await makeJob(ORG3, { productionMode: 'in_house', clientSku: 'RG-1KG', packedUnits: 500, batchCode: 'IH-001', product: 'Ragi Flour', packSizeGrams: 1000, packForm: 'pouch' })
  await recordProduction({ ...job.toObject(), orgId: ORG3 }, 'seed')
  await recordDispatch(ORG3, String(job._id), 150, undefined as any, 'seed')
  const lotDoc = await (await import('./models/FinishedGoodsLot')).default.findOne({ orgId: ORG3, jobId: job._id })
  const ledger = await FinishedGoodsLedger.find({ orgId: ORG3, lotId: lotDoc!._id }).lean()
  const onHand = ledger.reduce((s, r) => s + (r.delta as number), 0)
  expect(onHand).toBe(350) // 500 produced − 150 dispatched
})
