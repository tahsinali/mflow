import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import GrnDocument from './models/GrnDocument'

// Blinkit's consolidated GRN prints no invoice number. When it receipts two dispatches on one PO, B2B Billing splits
// it by SKU so each invoice row shows its own share (PO 49990010133782, MS001349 + MS001350).
const BL = '29AAICB0000A1Z5'
const PO = '49990010133782'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`
const challan = (orgId: string, inv: string, day: string, lines: [string, number][]) => Challan.create({
  orgId, clientGstin: BL, clientName: 'BLINK COMMERCE PRIVATE LIMITED', poNumbers: [PO], status: 'dispatched', gstMode: 'intra', createdBy: 's',
  externalInvoiceNo: inv, dispatchedAt: new Date(`${day}T10:00:00+05:30`),
  lines: lines.map(([clientSku, dispatchedUnits]) => ({ jobId: new mongoose.Types.ObjectId(), clientSku, dispatchedUnits, unitSellPrice: 100, gstRate: 5 })),
})
const line = (clientSku: string, qty: number) => ({ clientSku, qty, unitRate: 100, gstRate: 5, value: qty * 105 })

describe('B2B Billing: a GRN with no invoice number pinned to two dispatches', () => {
  beforeAll(async () => { await connectDB() })

  test('is split by SKU across the two invoice rows; 0-received PO lines and short SKUs stay on their dispatch', async () => {
    const o = await makeOrg()
    const a = await challan(o, 'MS001349', '2026-10-27', [['A', 20], ['B', 12]])
    const b = await challan(o, 'MS001350', '2026-10-27', [['C', 17]])
    await GrnDocument.create({ orgId: o, fileHash: 'x'.repeat(64), source: 'inbound_email', uploadedAt: new Date(), uploadedBy: 'inbound-email', clientGstin: BL,
      grnDate: '2026-10-29', parsedPoNumber: PO, poNumber: PO, challanIds: [a._id, b._id],
      lines: [line('A', 20), line('C', 17), line('B', 10), line('Z', 0)] })
    const rows = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
    expect(rows.map(r => [r.invoiceNo, r.grnValue, r.grnUnits, r.status]).sort()).toEqual([
      ['MS001349', 3150, 30, 'short'],
      ['MS001350', 1785, 17, 'received'],
    ])
  })
})
