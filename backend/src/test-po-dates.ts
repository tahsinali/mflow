import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, makePoDraft } from './test/http'
import { dueDateFromParsed } from './services/poDates'

// WS-5 #11a — the two PO dates are now USER-ENTERED in review (parser no longer extracts them):
//   • poExpiryDate      — when the PO itself lapses (drives the expiry sweep)
//   • dispatchTargetDate — when we plan to ship; the ONLY date that drives scheduling + display
// These lock the contract: PATCH accepts dispatchTargetDate and recomputes rush from it, and
// job scheduling (deliveryDeadline) flows from dispatchTargetDate, not poExpiryDate.

const ORG = 'org-dates'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

const atMidnight = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
const daysFromNow = (n: number) => atMidnight(new Date(Date.now() + n * 86_400_000))

// The create gate blocks lines whose SKU mapping isn't confirmed. These tests fabricate drafts directly
// (no upload), so seed a confirmed mapping for the line SKU to reach the create path under test.
const seedConfirmedSku = (sku: string) => ClientSkuMapping.create({
  orgId: ORG, clientGstin: 'G', clientName: 'Acme', clientSku: sku, productLabel: 'Ragi Flour',
  grainVariety: 'ragi', packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house',
  status: 'confirmed', confirmedBy: 'uid-pm', confirmedAt: new Date(),
})

beforeAll(async () => {
  await connectDB()
})

describe('dueDateFromParsed — expiry-derived scheduling (Tahsin\'s call, 2026-08-22)', () => {
  const dayMs = 24 * 60 * 60 * 1000
  it('uses one day before the PO\'s own expiry date when the document shows one', () => {
    const dispatch = new Date('2026-09-01T13:00:00.000Z')  // FirstClub's bad habit: same as release date
    const expiry = new Date('2026-09-10T13:00:00.000Z')
    const due = dueDateFromParsed(dispatch, expiry)
    expect(due!.getTime()).toBe(expiry.getTime() - dayMs)
    expect(due!.getTime()).not.toBe(dispatch.getTime())
  })
  it('falls back to the raw parsed dispatch date when the document shows no expiry date', () => {
    const dispatch = new Date('2026-09-01T13:00:00.000Z')
    expect(dueDateFromParsed(dispatch, null)!.getTime()).toBe(dispatch.getTime())
  })
  it('is null when neither date is present', () => {
    expect(dueDateFromParsed(null, null)).toBeNull()
  })
})

describe('PO dates — dispatchTargetDate drives rush (#11a)', () => {
  it('PATCH sets dispatchTargetDate and marks rush when dispatch is tomorrow', async () => {
    const draft = await makePoDraft(ORG, { poNumber: 'DT-1' })
    const res = await as(pm).patch(`/api/po/${draft._id}`).send({ dispatchTargetDate: daysFromNow(1).toISOString() })
    expect(res.status).toBe(200)
    const reloaded = await PoDraft.findById(draft._id).lean()
    expect(atMidnight(reloaded!.dispatchTargetDate as Date).getTime()).toBe(daysFromNow(1).getTime())
    expect(reloaded!.rush).toBe(true)
  })

  it('PATCH clears rush when dispatch is far in the future', async () => {
    const draft = await makePoDraft(ORG, { poNumber: 'DT-2', rush: true })
    const res = await as(pm).patch(`/api/po/${draft._id}`).send({ dispatchTargetDate: daysFromNow(30).toISOString() })
    expect(res.status).toBe(200)
    const reloaded = await PoDraft.findById(draft._id).lean()
    expect(reloaded!.rush).toBe(false)
  })
})


