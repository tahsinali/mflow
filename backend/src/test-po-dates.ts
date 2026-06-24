import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { as, makePoDraft } from './test/http'

// WS-5 #11a — the two PO dates are now USER-ENTERED in review (parser no longer extracts them):
//   • poExpiryDate      — when the PO itself lapses (drives the expiry sweep)
//   • dispatchTargetDate — when we plan to ship; the ONLY date that drives scheduling + display
// These lock the contract: PATCH accepts dispatchTargetDate and recomputes rush from it, and
// job scheduling (deliveryDeadline) flows from dispatchTargetDate, not poExpiryDate.

const ORG = 'org-dates'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

const atMidnight = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
const daysFromNow = (n: number) => atMidnight(new Date(Date.now() + n * 86_400_000))

beforeAll(async () => {
  await connectDB()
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
    const res = await as(pm).post(`/api/po/${draft._id}/create`)
    expect(res.status).toBe(200)
    const job = await ProductionJob.findOne({ orgId: ORG, poNumber: 'DT-3' }).lean()
    expect(job).toBeTruthy()
    expect(atMidnight(job!.deliveryDeadline as Date).getTime()).toBe(dispatch.getTime())
  })
})
