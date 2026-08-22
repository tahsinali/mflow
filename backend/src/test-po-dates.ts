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

describe('PO dates — job scheduling flows from dispatchTargetDate (#11a)', () => {
  it('create derives job.deliveryDeadline from dispatchTargetDate, not poExpiryDate', async () => {
    const dispatch = daysFromNow(10)
    const expiry = daysFromNow(20) // deliberately different — must NOT be used for scheduling
    const draft = await makePoDraft(ORG, {
      poNumber: 'DT-3', dispatchTargetDate: dispatch, poExpiryDate: expiry,
      lines: [{ clientSku: 'SKU-DT', description: 'Ragi 1kg', qty: 5, grainVariety: 'ragi', productLabel: 'Ragi Flour', packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house' }],
    })
    await seedConfirmedSku('SKU-DT')
    const res = await as(pm).post(`/api/po/${draft._id}/create`)
    expect(res.status).toBe(200)
    const job = await ProductionJob.findOne({ orgId: ORG, poNumber: 'DT-3' }).lean()
    expect(job).toBeTruthy()
    expect(atMidnight(job!.deliveryDeadline as Date).getTime()).toBe(dispatch.getTime())
  })
})

describe('PO dates — editable after creation, propagates to jobs (fix data-entry mistakes)', () => {
  it('PATCH on a CREATED PO updates the dates and pushes the new dispatch date onto member jobs', async () => {
    const dispatch = daysFromNow(10)
    const draft = await makePoDraft(ORG, {
      poNumber: 'DT-4', dispatchTargetDate: dispatch, poExpiryDate: daysFromNow(20),
      lines: [{ clientSku: 'SKU-DT4', description: 'Ragi 1kg', qty: 5, grainVariety: 'ragi', productLabel: 'Ragi Flour', packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house' }],
    })
    await seedConfirmedSku('SKU-DT4')
    expect((await as(pm).post(`/api/po/${draft._id}/create`)).status).toBe(200)
    const before = await ProductionJob.findOne({ orgId: ORG, poNumber: 'DT-4' }).lean()
    expect(atMidnight(before!.deliveryDeadline as Date).getTime()).toBe(dispatch.getTime())

    // manager corrects a mistyped dispatch date on the now-created PO
    const corrected = daysFromNow(14)
    const res = await as(pm).patch(`/api/po/${draft._id}`).send({ dispatchTargetDate: corrected.toISOString() })
    expect(res.status).toBe(200) // was 404 before — created POs were locked

    const draftAfter = await PoDraft.findById(draft._id).lean()
    expect(atMidnight(draftAfter!.dispatchTargetDate as Date).getTime()).toBe(corrected.getTime())
    const jobAfter = await ProductionJob.findOne({ orgId: ORG, poNumber: 'DT-4' }).lean()
    expect(atMidnight(jobAfter!.deliveryDeadline as Date).getTime()).toBe(corrected.getTime())
  })
})
