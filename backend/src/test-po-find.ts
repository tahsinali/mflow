import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import { findPos } from './services/poAggregator'
import { closePos } from './services/openPoBook'
import { as } from './test/http'

const G = '29ABCDE1234F1Z5'

test('find PO: part of a number, any case, across runs; cancelled ones are found but marked', async () => {
  await connectDB()
  const ORG = 'po-find'
  await PoDraft.create({ orgId: ORG, clientName: 'Moksh Enterprises', clientGstin: G, status: 'review', createdBy: 's', poNumber: 'MBEPO81361 + MBIPO455293',
    dispatchTargetDate: new Date('2026-11-17T07:30:00Z'), lines: [{ clientSku: 'A', qty: 1 }],
    sourcePos: [{ poNumber: 'MBEPO81361', clientGstin: G, lines: [{ clientSku: 'A', qty: 1 }] }, { poNumber: 'MBIPO455293', clientGstin: G, lines: [{ clientSku: 'A', qty: 1 }] }] })
  await PoDraft.create({ orgId: ORG, clientName: 'Other', clientGstin: G, status: 'discarded', createdBy: 's', poNumber: 'MBEPO99999', lines: [{ clientSku: 'A', qty: 1 }] })
  await closePos(ORG, 'u', [{ poNumber: 'MBIPO455293', clientGstin: G }], 'Client cancelled')

  const r = await findPos(ORG, 'Asia/Kolkata', 'mbepo8')
  expect(r.map(x => [x.poNumber, x.target, x.voided])).toEqual([['MBEPO81361', '2026-11-17', false]])
  expect((await findPos(ORG, 'Asia/Kolkata', '455293')).map(x => [x.poNumber, x.voided])).toEqual([['MBIPO455293', true]])
  expect(await findPos(ORG, 'Asia/Kolkata', 'MB')).toEqual([])                 // under 3 characters
  expect(await findPos(ORG, 'Asia/Kolkata', '99999')).toEqual([])              // discarded runs never were orders
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/po/aggregator/find?q=81361')).body.length).toBe(1)
})

test('aggregator totals: every PO counts its full order (completed / closed too), a cancelled one shows but counts 0', async () => {
  const { aggregatorPos } = await import('./services/poAggregator')
  await connectDB()
  const ORG = 'po-agg-counted'
  const mk = (po: string, status: 'review' | 'completed', qty: number) => PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: G, status, createdBy: 's', poNumber: po,
    dispatchTargetDate: new Date('2026-11-20T07:30:00Z'), lines: [{ clientSku: 'A', qty, packSizeGrams: 1000 }], sourcePos: [{ poNumber: po, clientGstin: G, lines: [{ clientSku: 'A', qty }] }] })
  await mk('OPEN1', 'review', 100)
  await mk('DONE1', 'completed', 50)
  await mk('WNF1', 'review', 30)
  await mk('CAN1', 'review', 70)
  await closePos(ORG, 'u', [{ poNumber: 'WNF1', clientGstin: G }], 'Will not fulfill')
  await closePos(ORG, 'u', [{ poNumber: 'CAN1', clientGstin: G }], 'Client cancelled')
  const rows = (await aggregatorPos(ORG, 'Asia/Kolkata', '2026-11-20', '2026-11-20')).flatMap(p => p.members)
  const by = Object.fromEntries(rows.map(m => [m.poNumber, [m.counted, m.countedKg, m.voided, m.owed]]))
  expect(by).toEqual({ OPEN1: [100, 100, false, 100], DONE1: [50, 50, false, 0], WNF1: [30, 30, false, 0], CAN1: [0, 0, true, 0] })
})
