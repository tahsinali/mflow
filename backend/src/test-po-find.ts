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
