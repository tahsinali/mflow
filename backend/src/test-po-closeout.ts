import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoCloseout from './models/PoCloseout'

const ORG = 'test-closeout'

test('PoCloseout: create + unique (orgId, poNumber, clientGstin)', async () => {
  await connectDB()
  await PoCloseout.init()
  await PoCloseout.deleteMany({ orgId: ORG })
  const doc = await PoCloseout.create({
    orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', clientName: 'Acme',
    closeReason: 'all_dispatched', closedAt: new Date('2026-07-03'),
    orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500,
    receivedValue: 10500, dispatchGap: 0, reconGap: 0, mlotTotal: 0, challanIds: [],
  })
  expect(doc.get('mlotTotal')).toBe(0)
  await expect(PoCloseout.create({
    orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', closeReason: 'expired',
    closedAt: new Date(), orderedUnits: 1, orderedValue: 1, dispatchedUnits: 0,
    dispatchedValue: 0, dispatchGap: 1, mlotTotal: 1, challanIds: [],
  })).rejects.toThrow()
})
