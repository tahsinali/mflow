import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import GrnDocument from './models/GrnDocument'
import { buildDocLines, fileGrnDocument, normGstin } from './services/grnDocument'
import type { ParsedGrn } from './services/grnParse'

test('buildDocLines: printed total wins; computed only checks it; PO price only when the GRN has neither', () => {
  const [a, b, c, d] = buildDocLines([
    { clientSku: 'A', receivedQty: 4, unitRate: 100, gstRate: 5 },                     // computed 420
    { clientSku: 'B', receivedQty: 15, unitRate: 68.57, gstRate: 5, lineAmount: 1080 }, // Hyperpure: paise apart → no mark
    { clientSku: 'C', receivedQty: 2, unitRate: 100, gstRate: 5, lineAmount: 999 },     // misread → marked, still counts
    { clientSku: 'D', receivedQty: 3 },                                                  // no rate on the GRN
  ], new Map([['D', { unitPrice: 10, gstRate: 5 }], ['A', { unitPrice: 1, gstRate: 0 }]]))
  expect(a).toMatchObject({ value: 420, priceSource: 'grn', amountMismatch: false })
  expect(b).toMatchObject({ value: 1080, amountMismatch: false })
  expect(c).toMatchObject({ value: 999, amountMismatch: true })
  expect(d).toMatchObject({ value: 31.5, unitRate: 10, priceSource: 'po' })
  expect(buildDocLines([{ clientSku: 'E', receivedQty: 1 }])[0]).toMatchObject({ value: null, priceSource: null })
  // Not received (Hyperpure's Excel lists every PO SKU, rate blank on the undelivered ones) ⇒ ₹0, not unpriced.
  expect(buildDocLines([{ clientSku: 'F', receivedQty: 0 }])[0]).toMatchObject({ value: 0, priceSource: null })
})

test('normGstin: uppercases and validates shape', () => {
  expect(normGstin(' 29aapcm0407k1z7 ')).toBe('29AAPCM0407K1Z7')
  expect(normGstin('G1')).toBeNull()
})

test('fileGrnDocument: needs a GSTIN (GRN or matched PO), dedups on file and on printed GRN number, PO price fallback', async () => {
  await connectDB()
  const parsed = (gstin: string | null, grnNumber?: string): ParsedGrn => ({ client: { name: null, gstin }, grnNumber, lines: [{ clientSku: 'S1', receivedQty: 2 }] })
  expect(await fileGrnDocument({ orgId: 'A', parsed: parsed(null), fileHash: 'h0', source: 'upload', uploadedBy: 'u' })).toEqual({ ok: false, error: 'no_client' })

  await PoDraft.create({ orgId: 'A', poNumber: 'PO1', clientGstin: '29AAPCM0407K1Z7', createdBy: 's', status: 'created', dispatchTargetDate: new Date(),
    sourcePos: [{ poNumber: 'PO1', clientGstin: '29AAPCM0407K1Z7', lines: [{ clientSku: 'S1', qty: 2, unitPrice: 100, gstRate: 5 }] }] })
  const r = await fileGrnDocument({ orgId: 'A', parsed: parsed(null, 'G-1'), fileHash: 'h1', source: 'upload', uploadedBy: 'u', poNumber: 'PO1', fallbackGstin: '29AAPCM0407K1Z7' })
  expect(r.ok).toBe(true)
  const d = await GrnDocument.findOne({ orgId: 'A', fileHash: 'h1' }).lean() as any
  expect(d).toMatchObject({ clientGstin: '29AAPCM0407K1Z7', poNumber: 'PO1', isTest: false })
  expect(d.lines[0]).toMatchObject({ value: 210, priceSource: 'po' })

  expect(await fileGrnDocument({ orgId: 'A', parsed: parsed('29AAPCM0407K1Z7'), fileHash: 'h1', source: 'upload', uploadedBy: 'u' })).toEqual({ ok: false, error: 'duplicate' })
  expect(await fileGrnDocument({ orgId: 'A', parsed: parsed('29AAPCM0407K1Z7', 'G-1'), fileHash: 'h2', source: 'upload', uploadedBy: 'u' })).toEqual({ ok: false, error: 'duplicate' })
  expect((await fileGrnDocument({ orgId: 'B', parsed: parsed('29AAPCM0407K1Z7', 'G-1'), fileHash: 'h1', source: 'upload', uploadedBy: 'u' })).ok).toBe(true)   // other org
})
