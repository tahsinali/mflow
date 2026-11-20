import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as } from './test/http'
import { buildPlanner } from './services/plannerBoard'
import { buildProgress } from './services/plannerProgress'

// PO aggregator (Tahsin 2026-10-21): open POs by ship day; moving them sticks, is undoable, and past expiry only warns.
const ORG = 'po-aggregator'
const pm = as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' })
const at = (d: string) => new Date(`${d}T07:30:00Z`)   // 13:00 IST

async function po(no: string, target: string, expiry: string | null, status: 'review' | 'created' | 'completed' = 'review', qty = 10) {
  return PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: '36BLINK', status, createdBy: 's', poNumber: no,
    dispatchTargetDate: at(target), ...(expiry ? { poExpiryDate: at(expiry) } : {}),
    sourcePos: [{ poNumber: no, clientGstin: '36BLINK', lines: [{ clientSku: 'S1', qty }] }], lines: [{ clientSku: 'S1', qty, productLabel: 'X' }] })
}
beforeEach(async () => { await connectDB(); await PoDraft.deleteMany({ orgId: ORG }); await ProductionJob.deleteMany({ orgId: ORG }); await Challan.deleteMany({ orgId: ORG }); await PoCloseout.deleteMany({ orgId: ORG }) })

test('lists the POs due in the window, one row per Sales Order, with units and expiry (completed too, not movable)', async () => {
  await po('B1', '2026-10-22', '2026-10-25'); await po('B2', '2026-10-22', null, 'created', 5)
  await po('B3', '2026-10-30', null); await po('B4', '2026-10-22', null, 'completed')
  const r = await pm.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')
  expect(r.status).toBe(200)
  expect(r.body.canMove).toBe(true)
  expect(r.body.pos.map((p: any) => [p.poNumbers[0], p.target, p.units, p.expiry, p.movedFrom, p.movable]).sort()).toEqual([
    ['B1', '2026-10-22', 10, '2026-10-25', null, true], ['B2', '2026-10-22', 5, null, null, true], ['B4', '2026-10-22', 10, null, null, false]])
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

const challan = (po: string, units: number) => Challan.create({ orgId: ORG, clientGstin: '36BLINK', clientName: 'Blinkit', poNumbers: [po], status: 'dispatched',
  gstMode: 'inter', createdBy: 's', dispatchedAt: at('2026-10-21'), lines: [{ clientSku: 'S1', dispatchedUnits: units, unitSellPrice: 10, gstRate: 5 }] })

test('each PO carries what shipped (capped at what was ordered) and whether it was closed out; a completed one cannot be moved', async () => {
  await po('B1', '2026-10-22', null); await po('B2', '2026-10-22', null, 'review', 20); const done = await po('B3', '2026-10-23', null, 'completed')
  await challan('B2', 5); await challan('B3', 12)
  await PoCloseout.create({ orgId: ORG, poNumber: 'B3', clientGstin: '36BLINK', closeReason: 'all_dispatched', closedAt: at('2026-10-21'), closedBy: 's' })
  const r = await pm.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')
  const of = (no: string) => r.body.pos.find((p: any) => p.poNumbers[0] === no)
  expect(of('B1')).toMatchObject({ shipped: 0, members: [{ poNumber: 'B1', ordered: 10, shipped: 0, closed: false }] })
  expect(of('B2')).toMatchObject({ shipped: 5, members: [{ poNumber: 'B2', ordered: 20, shipped: 5 }] })
  expect(of('B3')).toMatchObject({ shipped: 10, status: 'completed', movable: false, members: [{ poNumber: 'B3', ordered: 10, shipped: 10, closed: true }] })
  const m = await pm.post('/api/po/aggregator/move').send({ moves: [{ draftId: String(done._id), date: '2026-10-25' }] })
  expect(m.body).toMatchObject({ moved: 0, skipped: [String(done._id)] })
})

test('Close with a reason from the planner: the PO goes grey (closed short) on its day, Progress says why, Reopen restores it', async () => {
  await ClientSkuMapping.deleteMany({ orgId: ORG })
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: '36BLINK', clientSku: 'S1', ourSku: 'MS-A', productLabel: 'A', packSizeGrams: 1000, status: 'confirmed' })
  const NOW = new Date('2026-10-21T06:00:00Z')
  const keep = await po('B1', '2026-10-22', null); const drop = await po('B2', '2026-10-23', null, 'review', 30)
  const agg0 = await pm.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')
  expect(agg0.body.canClose).toBe(true)
  const hr = as({ roles: ['hr'], orgId: ORG, uid: 'hr' })
  expect((await hr.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')).body.canClose).toBe(false)
  expect((await hr.post('/api/challans/close-pos').send({ reason: 'Will not fulfill', pos: [{ poNumber: 'B2', clientGstin: '36BLINK' }] })).status).toBe(403)
  const r = await pm.post('/api/challans/close-pos').send({ reason: 'Will not fulfill — no capacity', pos: [{ poNumber: 'B2', clientGstin: '36BLINK' }] })
  expect(r.body.closed).toEqual(['B2'])
  expect((await PoCloseout.findOne({ orgId: ORG, poNumber: 'B2' }))!.get('reasonCode')).toBe('will_not_fulfill')

  const agg = await pm.get('/api/po/aggregator?from=2026-10-21&to=2026-10-27')
  const b2 = agg.body.pos.find((p: any) => p.draftId === String(drop._id))
  expect(b2).toMatchObject({ closed: true, movable: false, members: [{ poNumber: 'B2', clientGstin: '36BLINK', closed: true, closeNote: 'Will not fulfill — no capacity' }] })
  expect(agg.body.pos.find((p: any) => p.draftId === String(keep._id)).closed).toBe(false)

  // Closed ahead of its date: not planned, but still on its (future) day, grey.
  const row = (await buildPlanner(ORG, '2026-10-19', NOW)).products.find(r => r.ourSku === 'MS-A')!
  expect(row.sos.map(s => s.poNumbers[0])).toEqual(['B1'])
  expect(row.requiredUnits).toBe(10)
  expect(row.closedSos).toMatchObject([{ poNumbers: ['B2'], target: '2026-10-23', units: 30, closedShort: true }])

  const prog = await buildProgress(ORG, '2026-10-19', '2026-10-25', NOW)
  expect(prog.runs.find(r => r.poNumbers[0] === 'B2')).toMatchObject({ state: 'closed_short', closeNote: 'Will not fulfill — no capacity', clientGstin: '36BLINK', ordered: 30 })
  expect(prog.orders.map(o => o.poNumbers[0])).toEqual(['B1'])

  // Reopen puts it back in the plan.
  expect((await pm.post('/api/challans/reopen-po').send({ poNumber: 'B2', clientGstin: '36BLINK' })).status).toBe(200)
  const back = (await buildPlanner(ORG, '2026-10-19', NOW)).products.find(r => r.ourSku === 'MS-A')!
  expect(back.sos.map(s => s.poNumbers[0]).sort()).toEqual(['B1', 'B2'])
  expect(back.closedSos).toEqual([])
})

test('moving one PO of an old batch splits it out: it moves alone, the rest stay, lines follow each PO', async () => {
  const GST = '29AAACB1234C1Z5'
  const run = await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: GST, status: 'review', createdBy: 's', poNumber: 'B1 + B2',
    dispatchTargetDate: at('2026-10-20'), poExpiryDate: at('2026-10-25'),
    sourcePos: [
      { poNumber: 'B1', clientGstin: GST, fileUrl: 'u1', lines: [{ clientSku: 'S', qty: 10 }, { clientSku: 'R', qty: 5 }] },
      { poNumber: 'B2', clientGstin: GST, fileUrl: 'u2', parsedExpiryDate: at('2026-10-24'), lines: [{ clientSku: 'S', qty: 7 }] },
    ],
    lines: [{ clientSku: 'S', qty: 17, productLabel: 'Sharbati 1kg', packSizeGrams: 1000 }, { clientSku: 'R', qty: 5, productLabel: 'Ragi', packSizeGrams: 500 }] })
  const r = await pm.post('/api/po/aggregator/move').send({ moves: [{ draftId: String(run._id), poNumber: 'B2', clientGstin: GST, date: '2026-10-22' }] })
  expect(r.status).toBe(200)
  expect(r.body.split).toHaveLength(1)
  const left = await PoDraft.findById(run._id).lean() as any
  expect(left.poNumber).toBe('B1')
  expect(left.sourcePos.map((m: any) => m.poNumber)).toEqual(['B1'])
  expect(left.lines.map((l: any) => [l.clientSku, l.qty, l.productLabel])).toEqual([['S', 10, 'Sharbati 1kg'], ['R', 5, 'Ragi']])
  expect(left.dispatchTargetDate.toISOString().slice(0, 10)).toBe('2026-10-20')
  const mine = await PoDraft.findById(r.body.split[0].draftId).lean() as any
  expect(mine).toMatchObject({ poNumber: 'B2', status: 'review', clientGstin: GST })
  expect(mine.sourcePos.map((m: any) => [m.poNumber, m.fileUrl])).toEqual([['B2', 'u2']])
  expect(mine.lines.map((l: any) => [l.clientSku, l.qty, l.productLabel])).toEqual([['S', 7, 'Sharbati 1kg']])
  expect(mine.dispatchTargetDate.toISOString().slice(0, 10)).toBe('2026-10-22')
  expect(mine.poExpiryDate.toISOString().slice(0, 10)).toBe('2026-10-24')
})
