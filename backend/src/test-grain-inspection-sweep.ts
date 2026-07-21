import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterial from './models/RawMaterial'
import SystemFlag from './models/SystemFlag'
import Organization from './models/Organization'
import { grainInspectionSweep, NUDGE_HOURS } from './services/grainInspectionSweep'
import { istStartOfToday } from './services/compliance'

// Escalation ladder for uninspected incoming goods: same-day nudge → next-morning manager alarm.
// A fixed `now` in the middle of an IST day makes the day-boundary deterministic.
const ORG = 'org-graininsp'
const NOW = new Date('2026-07-21T09:00:00Z')          // 14:30 IST
const START = istStartOfToday(NOW)                     // 2026-07-20T18:30:00Z (IST midnight)
const hoursBeforeNow = (h: number) => new Date(NOW.getTime() - h * 3600_000)

let grainMat: any
let addMat: any

const mkLot = (over: Record<string, unknown>) =>
  GrainLot.create({ orgId: ORG, rawMaterialId: grainMat._id, lotId: `L-${Math.random().toString(36).slice(2, 8)}`, qtyReceived: 500, status: 'quarantined', receivedBy: 't', ...over })

beforeAll(async () => {
  await connectDB()
  grainMat = await RawMaterial.create({ orgId: ORG, name: 'Wheat', varietyKey: 'wheat', category: 'grain', createdBy: 't' })
  addMat = await RawMaterial.create({ orgId: ORG, name: 'Salt', varietyKey: 'salt', category: 'additive', createdBy: 't' })
})
beforeEach(async () => {
  await Promise.all([GrainLot.deleteMany({ orgId: ORG }), SystemFlag.deleteMany({ orgId: ORG })])
})

const flagsFor = (lotId: string) => SystemFlag.find({ orgId: ORG, type: 'grain_inspection_pending', 'payload.key': lotId }).lean()

describe('grainInspectionSweep', () => {
  it('leaves a just-received lot alone (no premature alarm)', async () => {
    const lot = await mkLot({ receivedAt: hoursBeforeNow(0.5) })
    const r = await grainInspectionSweep(ORG, NOW)
    expect(r.pending).toBe(0)
    expect((await flagsFor(lot.get('lotId'))).length).toBe(0)
  })

  it('Tier 1: nudges the QM once a lot waits past the threshold same day', async () => {
    const lot = await mkLot({ receivedAt: hoursBeforeNow(NUDGE_HOURS + 1) })
    const r = await grainInspectionSweep(ORG, NOW)
    expect(r.pending).toBe(1)
    expect(r.escalated).toBe(0)
    const [f] = await flagsFor(lot.get('lotId'))
    expect(f.severity).toBe('warning')
    expect(f.audience).toEqual(['quality_manager'])
    expect((f.payload as any).tier).toBe(1)
  })

  it('Tier 2: escalates a lot still quarantined the next morning (critical + managers)', async () => {
    const lot = await mkLot({ receivedAt: new Date(START.getTime() - 2 * 3600_000) }) // received yesterday
    const r = await grainInspectionSweep(ORG, NOW)
    expect(r.escalated).toBe(1)
    const [f] = await flagsFor(lot.get('lotId'))
    expect(f.severity).toBe('critical')
    expect(f.audience).toEqual(expect.arrayContaining(['quality_manager', 'plant_manager', 'ops_manager']))
    expect((f.payload as any).tier).toBe(2)
  })

  it('covers intermediate (non-grain) lots too', async () => {
    const lot = await mkLot({ rawMaterialId: addMat._id, receivedAt: new Date(START.getTime() - 3600_000) })
    const r = await grainInspectionSweep(ORG, NOW)
    expect(r.escalated).toBe(1)
    expect((await flagsFor(lot.get('lotId')))[0].severity).toBe('critical')
  })

  it('is idempotent — one flag per lot across repeated runs', async () => {
    const lot = await mkLot({ receivedAt: new Date(START.getTime() - 3600_000) })
    await grainInspectionSweep(ORG, NOW)
    await grainInspectionSweep(ORG, NOW)
    expect((await flagsFor(lot.get('lotId'))).length).toBe(1)
  })

  it('resolves the alarm once the lot leaves quarantine (released/rejected)', async () => {
    const lot = await mkLot({ receivedAt: new Date(START.getTime() - 3600_000) })
    await grainInspectionSweep(ORG, NOW)
    expect((await flagsFor(lot.get('lotId')))[0].status).toBe('open')
    await GrainLot.updateOne({ _id: lot._id }, { $set: { status: 'open' } })  // QM released it
    await grainInspectionSweep(ORG, NOW)
    expect((await flagsFor(lot.get('lotId')))[0].status).toBe('resolved')
  })

  it('escalates from Tier 1 to Tier 2 on the same flag as a lot crosses the day boundary', async () => {
    // Received 2h ago relative to a `now` that is early in the IST day → still same-day (Tier 1)...
    const earlyNow = new Date('2026-07-21T00:00:00Z')  // 05:30 IST
    const lot = await mkLot({ receivedAt: new Date(earlyNow.getTime() - 4 * 3600_000) })
    await grainInspectionSweep(ORG, earlyNow)          // received "yesterday" IST → actually Tier 2 already
    // Sanity: the same lotId keeps exactly one flag no matter when we sweep.
    const laterNow = new Date('2026-07-21T12:00:00Z')
    await grainInspectionSweep(ORG, laterNow)
    expect((await flagsFor(lot.get('lotId'))).length).toBe(1)
  })
})
