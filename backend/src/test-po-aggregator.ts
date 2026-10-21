import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { as } from './test/http'

// PO aggregator (Tahsin 2026-10-21): open POs by ship day; moving them sticks, is undoable, and past expiry only warns.
const ORG = 'po-aggregator'
const pm = as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' })
const at = (d: string) => new Date(`${d}T07:30:00Z`)   // 13:00 IST

async function po(no: string, target: string, expiry: string | null, status: 'review' | 'created' | 'completed' = 'review', qty = 10) {
  return PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: '36BLINK', status, createdBy: 's', poNumber: no,
    dispatchTargetDate: at(target), ...(expiry ? { poExpiryDate: at(expiry) } : {}),
    sourcePos: [{ poNumber: no, clientGstin: '36BLINK', lines: [{ clientSku: 'S1', qty }] }], lines: [{ clientSku: 'S1', qty, productLabel: 'X' }] })
}
beforeEach(async () => { await connectDB(); await PoDraft.deleteMany({ orgId: ORG }); await ProductionJob.deleteMany({ orgId: ORG }) })

test('lists the open POs due in the window, one row per Sales Order, with units and expiry', async () => {
  await po('B1', '2026-10-22', '2026-10-25'); await po('B2', '2026-10-22', null, 'created', 5)
  await po('B3', '2026-10-30', null); await po('B4', '2026-10-22', null, 'completed')
  const r = await pm.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')
  expect(r.status).toBe(200)
  expect(r.body.canMove).toBe(true)
  expect(r.body.pos.map((p: any) => [p.poNumbers[0], p.target, p.units, p.expiry, p.movedFrom]).sort()).toEqual([
    ['B1', '2026-10-22', 10, '2026-10-25', null], ['B2', '2026-10-22', 5, null, null]])
})

test('a move sets the ship day, marks it as moved by hand, reaches the jobs, and moving back clears the mark', async () => {
  const d = await po('B1', '2026-10-22', '2026-10-25', 'created')
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 10, deliveryDeadline: at('2026-10-22'), createdBy: 's', poNumber: 'B1', status: 'in_progress' })
  await PoDraft.updateOne({ _id: d._id }, { $set: { createdJobIds: [job._id] } })
  const r = await pm.post('/api/po/aggregator/move').send({ moves: [{ draftId: String(d._id), date: '2026-10-24' }] })
  expect(r.body).toMatchObject({ moved: 1, pastExpiry: [] })
  const after = await PoDraft.findById(d._id).lean() as any
  expect(after.dispatchTargetDate).toEqual(at('2026-10-24'))
  expect(after.targetMoved.from).toEqual(at('2026-10-22'))
  expect((await ProductionJob.findById(job._id).lean() as any).deliveryDeadline).toEqual(at('2026-10-24'))
  const list = await pm.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')
  expect(list.body.pos[0]).toMatchObject({ target: '2026-10-24', movedFrom: '2026-10-22' })
  // Undo: back to the rules' date — no moved mark left.
  await pm.post('/api/po/aggregator/move').send({ moves: [{ draftId: String(d._id), date: '2026-10-22' }] })
  expect((await PoDraft.findById(d._id).lean() as any).targetMoved).toBeUndefined()
})

test('past its expiry is a warning, not a block; managers only may move', async () => {
  const d = await po('B1', '2026-10-22', '2026-10-23')
  const r = await pm.post('/api/po/aggregator/move').send({ moves: [{ draftId: String(d._id), date: '2026-10-26' }] })
  expect(r.body).toMatchObject({ moved: 1, pastExpiry: [{ poNumbers: ['B1'], expiry: '2026-10-23', to: '2026-10-26' }] })
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  expect((await sup.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')).body.canMove).toBe(false)
  expect((await sup.post('/api/po/aggregator/move').send({ moves: [{ draftId: String(d._id), date: '2026-10-22' }] })).status).toBe(403)
  expect((await pm.post('/api/po/aggregator/move').send({ moves: [{ draftId: 'nope', date: '2026-10-22' }] })).status).toBe(400)
})
