import { beforeAll, describe, expect, it, vi } from 'vitest'

// A first PO from a NEW client makes one Claude call per unknown SKU. Serially that outran the 60s
// Firebase Hosting rewrite timeout on an 18-line PO: the browser was told the upload failed while the
// backend went on to save the draft. These tests pin the three fixes — bounded-concurrency resolution
// (with order preserved), a unique index that survives a concurrent retry, and a post-write flag
// failure that can no longer report a saved draft as a parse error.

const PARSED_LINES = Array.from({ length: 8 }, (_, i) => ({
  clientSku: `SKU-${i}`, description: `Product ${i} 1kg`, qty: 10 + i,
  unitPrice: 50 + i, hsn: '1101', gstRate: 5,
}))

vi.mock('./services/poParse', () => ({
  parsePoPdf: vi.fn(async () => ({
    poNumber: 'CONC-1', clientName: 'ConcurrentCo', clientGstin: '29AAAAA1111A1Z5',
    dispatchDate: null, lines: PARSED_LINES,
  })),
}))

// Every SKU is unknown, so each resolves through the (mocked) slow proposal path. The delay is what
// makes a serial implementation measurably slower than a concurrent one.
const RESOLVE_DELAY_MS = 60
const inFlight = { now: 0, max: 0 }

vi.mock('./services/skuDetermination', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/skuDetermination')>()
  const ClientSkuMapping = (await import('./models/ClientSkuMapping')).default
  return {
    ...actual,
    determineLine: vi.fn(async (orgId: string, clientGstin: string, clientName: string, clientSku: string) => {
      inFlight.now++
      inFlight.max = Math.max(inFlight.max, inFlight.now)
      await new Promise(r => setTimeout(r, RESOLVE_DELAY_MS))
      inFlight.now--
      const mapping = await ClientSkuMapping.findOneAndUpdate(
        { orgId, clientGstin, clientSku },
        { $set: { clientName, productLabel: `Label ${clientSku}`, grainVariety: 'ragi', packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house', status: 'pending' } },
        { upsert: true, new: true },
      )
      return { mapping, isNew: true }
    }),
  }
})

import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import { as } from './test/http'

const ORG = 'org-upload-resilience'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

beforeAll(async () => {
  await connectDB()
  await PoDraft.syncIndexes()
})

describe('PO upload resilience', () => {
  it('resolves SKUs concurrently and keeps line order', async () => {
    inFlight.now = 0; inFlight.max = 0
    const res = await as(pm).post('/api/po/upload').send({ dataBase64: 'Y29uY3VycmVudA==' })
    expect(res.status).toBe(200)

    // Order must match the parsed PO exactly — workers write into their own slot, never push.
    expect(res.body.lines.map((l: any) => l.clientSku)).toEqual(PARSED_LINES.map(l => l.clientSku))
    expect(res.body.lines.map((l: any) => l.qty)).toEqual(PARSED_LINES.map(l => l.qty))

    // The whole point: more than one resolution in flight at once. Serial would peak at 1.
    expect(inFlight.max).toBeGreaterThan(1)
    // ...but bounded, so a 100-line PO can't fan out into a rate-limit wall.
    expect(inFlight.max).toBeLessThanOrEqual(6)
  })

  it('returns the winning draft instead of erroring when a concurrent retry races', async () => {
    await PoDraft.deleteMany({ orgId: ORG })
    // Two uploads of the SAME file fired together — neither read-then-write dedup can see the other,
    // so the unique index is what prevents a double draft. Both callers still get a usable draft.
    const [a, b] = await Promise.all([
      as(pm).post('/api/po/upload').send({ dataBase64: 'cmFjZS1zYW1lLWZpbGU=' }),
      as(pm).post('/api/po/upload').send({ dataBase64: 'cmFjZS1zYW1lLWZpbGU=' }),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(String(a.body._id)).toBe(String(b.body._id))
    expect(await PoDraft.countDocuments({ orgId: ORG })).toBe(1)
  })

  it('still reports success when the post-write advisory flag fails', async () => {
    await PoDraft.deleteMany({ orgId: ORG })
    const flags = await import('./services/flags')
    const spy = vi.spyOn(flags, 'emitFlag').mockRejectedValue(new Error('flag store down'))
    try {
      const res = await as(pm).post('/api/po/upload').send({ dataBase64: 'Zmxhz2ZhaWx1cmU=' })
      // Regression: this used to answer 400 po_parse_failed for a draft that WAS saved.
      expect(res.status).toBe(200)
      expect(res.body._id).toBeTruthy()
      expect(await PoDraft.countDocuments({ orgId: ORG })).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })
})
