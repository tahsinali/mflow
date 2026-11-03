import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import GrnReceipt from './models/GrnReceipt'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import { missingGrnPos } from './services/missingGrn'

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const run = (poNumber: string, due: string, extra: any = {}) => PoDraft.create({ orgId, poNumber, clientGstin: 'G1', clientName: 'FirstClub',
  status: 'created', dispatchTargetDate: new Date(`${due}T06:30:00Z`), createdBy: 'u', lines: [], ...extra })

test('lists POs due in the month with no GRN; dispatched ones first with their value', async () => {
  await run('PO-HASGRN', '2026-10-05')
  await GrnReceipt.create({ orgId, poNumber: 'PO-HASGRN', clientGstin: 'G1', grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'h' }] })
  await run('PO-SHIPPED', '2026-10-10')
  await Challan.create({ orgId, clientGstin: 'G1', status: 'dispatched', dispatchedAt: new Date('2026-10-09T05:00:00Z'), poNumbers: ['PO-SHIPPED'], createdBy: 'u',
    lines: [{ clientSku: 'S', dispatchedUnits: 10, unitSellPrice: 50 }] })
  await run('PO-PENDING', '2026-10-20')
  await run('PO-EMPTYRECEIPT', '2026-10-21')
  await GrnReceipt.create({ orgId, poNumber: 'PO-EMPTYRECEIPT', clientGstin: 'G1', grns: [] })   // receipt row, no GRN in it
  await run('PO-NOV', '2026-11-02')                                                        // other month
  await run('PO-WONT', '2026-10-12', { wontFulfill: { at: new Date(), by: 'u' } })            // won't fulfil
  await run('PO-DISCARDED', '2026-10-12', { status: 'discarded' })
  const { pos: rows } = await missingGrnPos(orgId, '2026-10')
  expect(rows.map(r => r.poNumber)).toEqual(['PO-SHIPPED', 'PO-PENDING', 'PO-EMPTYRECEIPT'])
  expect(rows[0]).toMatchObject({ dispatches: 1, dispatchedValue: 500, lastDispatchedAt: '2026-10-09', dispatchTargetDate: '2026-10-10' })
  expect(rows[1].dispatches).toBe(0)
})

test('a run with several member POs lists each one', async () => {
  await run('PO-A', '2026-10-05', { sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [] }, { poNumber: 'PO-B', clientGstin: 'G2', lines: [] }] })
  await GrnReceipt.create({ orgId, poNumber: 'PO-A', clientGstin: 'G1', grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'h' }] })
  const { pos: rows } = await missingGrnPos(orgId, '2026-10')
  expect(rows.map(r => `${r.clientGstin}:${r.poNumber}`)).toEqual(['G2:PO-B'])
})

test('carries the close reason; a never-shipped PO closed as client-cancelled or duplicate leaves the list, counted', async () => {
  await run('PO-CANCEL', '2026-10-05', { status: 'completed' })
  await run('PO-DUP', '2026-10-06', { status: 'completed' })
  await run('PO-EXPIRED', '2026-10-07', { status: 'completed' })
  await run('PO-CANCEL-SHIPPED', '2026-10-08', { status: 'completed' })
  await Challan.create({ orgId, clientGstin: 'G1', status: 'dispatched', dispatchedAt: new Date('2026-10-08T05:00:00Z'), poNumbers: ['PO-CANCEL-SHIPPED'], createdBy: 'u',
    lines: [{ clientSku: 'S', dispatchedUnits: 2, unitSellPrice: 50 }] })
  const close = (poNumber: string, closeNote: string) => PoCloseout.create({ orgId, poNumber, clientGstin: 'G1', closeReason: 'all_dispatched', closeNote,
    closedAt: new Date('2026-10-20T06:30:00Z'), challanIds: [] } as any)
  await close('PO-CANCEL', 'Client cancelled')
  await close('PO-DUP', 'Duplicate / entered by mistake')
  await close('PO-EXPIRED', 'PO expired')
  await close('PO-CANCEL-SHIPPED', 'Client cancelled')                 // shipped before the cancel → still needs its GRN
  const { pos, excluded } = await missingGrnPos(orgId, '2026-10')
  expect(pos.map(r => r.poNumber)).toEqual(['PO-CANCEL-SHIPPED', 'PO-EXPIRED'])
  expect(pos[1]).toMatchObject({ closeNote: 'PO expired', closedAt: '2026-10-20' })
  expect(excluded).toEqual([{ reason: 'Client cancelled', count: 1 }, { reason: 'Duplicate / entered by mistake', count: 1 }])
})
