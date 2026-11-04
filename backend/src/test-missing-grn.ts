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
  await run('PO-DISCARDED', '2026-10-12', { status: 'discarded' })
  const rows = await missingGrnPos(orgId, '2026-10')
  expect(rows.map(r => r.poNumber)).toEqual(['PO-SHIPPED', 'PO-PENDING', 'PO-EMPTYRECEIPT'])
  expect(rows[0]).toMatchObject({ dispatches: 1, dispatchedValue: 500, lastDispatchedAt: '2026-10-09', dispatchTargetDate: '2026-10-10' })
  expect(rows[1].dispatches).toBe(0)
})

test('a run with several member POs lists each one', async () => {
  await run('PO-A', '2026-10-05', { sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [] }, { poNumber: 'PO-B', clientGstin: 'G2', lines: [] }] })
  await GrnReceipt.create({ orgId, poNumber: 'PO-A', clientGstin: 'G1', grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'h' }] })
  const rows = await missingGrnPos(orgId, '2026-10')
  expect(rows.map(r => `${r.clientGstin}:${r.poNumber}`)).toEqual(['G2:PO-B'])
})

test('each PO carries why and when it was closed — client-cancelled ones stay listed', async () => {
  await run('PO-CANCEL', '2026-10-05', { status: 'completed' })
  await run('PO-EXPIRED', '2026-10-07', { status: 'completed' })
  await run('PO-OPEN', '2026-10-09')
  const close = (poNumber: string, closeNote: string) => PoCloseout.create({ orgId, poNumber, clientGstin: 'G1', closeReason: 'all_dispatched', closeNote,
    closedAt: new Date('2026-10-20T06:30:00Z'), challanIds: [] } as any)
  await close('PO-CANCEL', 'Client cancelled')
  await close('PO-EXPIRED', 'PO expired')
  const rows = await missingGrnPos(orgId, '2026-10')
  expect(rows.map(r => [r.poNumber, r.closeNote, r.closedAt])).toEqual([
    ['PO-CANCEL', 'Client cancelled', '2026-10-20'], ['PO-EXPIRED', 'PO expired', '2026-10-20'], ['PO-OPEN', null, null]])
})

test('a dismissed PO is flagged dismissed — until it is dispatched again; restore undoes it', async () => {
  const { as } = await import('./test/http')
  await run('PO-DISMISS', '2026-10-06', { status: 'completed' })
  const pm = as({ roles: ['plant_manager'], orgId, uid: 'pm' })
  expect((await pm.post('/api/reports/pnl/missing-grn/dismiss').send({ poNumber: 'PO-DISMISS', clientGstin: 'G1', dismissed: true })).status).toBe(200)
  expect((await missingGrnPos(orgId, '2026-10')).find(r => r.poNumber === 'PO-DISMISS')?.dismissed).toBe(true)
  // Dispatched after the dismissal: revenue is now waiting on a GRN, so it comes back.
  await Challan.create({ orgId, clientGstin: 'G1', status: 'dispatched', dispatchedAt: new Date('2026-10-07T05:00:00Z'), poNumbers: ['PO-DISMISS'], createdBy: 'u',
    lines: [{ clientSku: 'S', dispatchedUnits: 1, unitSellPrice: 10 }] })
  expect((await missingGrnPos(orgId, '2026-10')).find(r => r.poNumber === 'PO-DISMISS')?.dismissed).toBe(false)
  // Dismiss again, then restore.
  await pm.post('/api/reports/pnl/missing-grn/dismiss').send({ poNumber: 'PO-DISMISS', clientGstin: 'G1', dismissed: true })
  expect((await missingGrnPos(orgId, '2026-10')).find(r => r.poNumber === 'PO-DISMISS')?.dismissed).toBe(true)
  await pm.post('/api/reports/pnl/missing-grn/dismiss').send({ poNumber: 'PO-DISMISS', clientGstin: 'G1', dismissed: false })
  expect((await missingGrnPos(orgId, '2026-10')).find(r => r.poNumber === 'PO-DISMISS')?.dismissed).toBe(false)
  expect((await as({ roles: ['packer'], orgId, uid: 'p' }).post('/api/reports/pnl/missing-grn/dismiss').send({ poNumber: 'PO-DISMISS', clientGstin: 'G1', dismissed: true })).status).toBe(403)
})
