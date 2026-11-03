import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import ImportedInvoice from './models/ImportedInvoice'
import GrnDocument from './models/GrnDocument'
import AccountEntry from './models/AccountEntry'
import { redateGrnDispatch } from './services/grnDispatchDate'

// A GRN-recorded dispatch is dated by its invoice — the sheet row first, else the GRN's printed invoice date — never
// by the day the GRN reached MFlow. Keyed-in dispatches keep their date.

const G = '29AAACM0000A1Z5'
let orgId: string
let seq = 0
beforeEach(async () => { await connectDB(); orgId = `org-grndate-${Date.now()}-${seq++}` })

const grnAt = new Date('2026-11-01T06:00:00Z')
const dispatch = async (o: Record<string, any>) => (await Challan.collection.insertOne({
  orgId, clientGstin: G, clientName: 'C', poNumbers: ['PO-1'], status: 'dispatched', lines: [], dispatchedAt: grnAt, isTest: false, ...o,
} as any)).insertedId
const sheet = (o: Record<string, any>) => ImportedInvoice.create({
  orgId, clientGstin: G, sheetInvoiceNo: o.invoiceNo, looseKey: o.invoiceNo.replace(/^MS0*/, 'MS'), dispatchDate: o.invoiceDate,
  dispatchDateSource: 'invoice_date', total: 100, outstanding: 0, importedBy: 'u', poNumber: 'PO-1', ...o,
})
const day = async (id: unknown) => new Date(+((await Challan.findById(id).lean()) as any).dispatchedAt + 5.5 * 3600e3).toISOString().slice(0, 10)

test('takes the sheet invoice date, moving its receivable with it', async () => {
  const id = await dispatch({ challanNo: 'GRNDISP-PO-1', externalInvoiceNo: 'MS1148' })
  await sheet({ invoiceNo: 'MS1148', invoiceDate: '2026-09-30' })
  await AccountEntry.create({ orgId, type: 'receivable', source: { kind: 'challan', id }, amount: 100, issuedAt: grnAt, termsDays: 10, status: 'open' })
  expect(await redateGrnDispatch(orgId, id)).not.toBeNull()
  expect(await day(id)).toBe('2026-09-30')
  const ar: any = await AccountEntry.findOne({ orgId, 'source.id': id }).lean()
  expect(new Date(+ar.dueDate + 5.5 * 3600e3).toISOString().slice(0, 10)).toBe('2026-10-10')
  expect(await redateGrnDispatch(orgId, id)).toBeNull()            // already on its invoice date
})

test('a sheet invoice on another PO is not this dispatch; the GRN-printed date is the fallback', async () => {
  const id = await dispatch({ challanNo: 'GRNDISP-PO-1', externalInvoiceNo: 'MS1253' })
  await sheet({ invoiceNo: 'MS1253', invoiceDate: '2026-07-01', poNumber: 'PO-9' })
  await GrnDocument.create({ orgId, clientGstin: G, fileHash: `h${seq}`, source: 'upload', uploadedAt: grnAt, uploadedBy: 'u', poNumber: 'PO-1',
    lines: [{ clientSku: 'S', qty: 1, invoiceNo: 'MS001253', invoiceKey: 'MS001253', invoiceDate: '2026-10-20' }] })
  // the GRN printed MS001253 — a different spelling; only an exact key on the GRN counts
  expect(await redateGrnDispatch(orgId, id)).toBeNull()
  await GrnDocument.create({ orgId, clientGstin: G, fileHash: `k${seq}`, source: 'upload', uploadedAt: grnAt, uploadedBy: 'u', poNumber: 'PO-1',
    lines: [{ clientSku: 'S', qty: 1, invoiceNo: 'MS1253', invoiceKey: 'MS1253', invoiceDate: '2026-10-21' }] })
  await redateGrnDispatch(orgId, id)
  expect(await day(id)).toBe('2026-10-21')
})

test('a placeholder dispatch takes the date of the GRN that recorded it; a keyed-in dispatch is never moved', async () => {
  const id = await dispatch({ challanNo: 'GRNDISP-PO-1', externalInvoiceNo: 'GRNDISP-PO-1' })
  await GrnDocument.create({ orgId, clientGstin: G, fileHash: 'hint', source: 'upload', uploadedAt: grnAt, uploadedBy: 'u', poNumber: 'PO-1',
    lines: [{ clientSku: 'S', qty: 1, invoiceNo: 'MS0975', invoiceKey: 'MS0975', invoiceDate: '2026-09-09' }] })
  await sheet({ invoiceNo: 'MS0975', invoiceDate: '2026-09-08' })
  await redateGrnDispatch(orgId, id, 'hint')
  expect(await day(id)).toBe('2026-09-08')                          // the sheet row for the number the GRN printed
  const keyed = await dispatch({ challanNo: 'CH/2026-27/1', externalInvoiceNo: 'MS1148' })
  await sheet({ invoiceNo: 'MS1148', invoiceDate: '2026-09-30' })
  expect(await redateGrnDispatch(orgId, keyed)).toBeNull()
})
