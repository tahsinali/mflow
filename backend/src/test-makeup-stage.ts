import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import PoDraft from './models/PoDraft'
import Task from './models/Task'
import MillRun from './models/MillRun'
import PackTally from './models/PackTally'
import SubLot from './models/SubLot'
import ProductConfig from './models/ProductConfig'
import { spawnStageMakeup } from './services/makeup'
import { createTasksForJob, completeTask } from './services/taskEngine'

// A unit-based parent (100 × 1kg) with a PO tracker, as it would look mid-flow (still in production).
async function makeParent(org: string, over: Record<string, unknown> = {}) {
  const parent = await ProductionJob.create({
    orgId: org, product: 'Atta', productCategory: 'flour', qty: 100, unit: 'kg',
    deliveryDeadline: new Date('2026-08-01'), createdBy: 'seed', poNumber: 'PO-M', clientGstin: 'G1',
    clientName: 'Acme', clientSku: 'S1', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000,
    grainVariety: 'atta', shortId: 'SH-24', productionMode: 'in_house',
    sourceAllocations: [{ poNumber: 'PO-M', clientGstin: 'G1', units: 100 }], ...over,
  } as any)
  await PoDraft.create({
    orgId: org, poNumber: 'PO-M', clientGstin: 'G1', clientName: 'Acme', status: 'created', createdBy: 'seed',
    createdJobIds: [parent._id], lines: [{ clientSku: 'S1', qty: 100, jobId: parent._id, packSizeGrams: 1000 }],
  })
  return parent
}

const children = (org: string, parentId: mongoose.Types.ObjectId) =>
  ProductionJob.find({ orgId: org, parentJobId: parentId }).sort({ createdAt: 1 })

describe('spawnStageMakeup — cumulative, per-stage backorder children', () => {
  beforeAll(async () => { await connectDB() })

  it('spawns only the NEW increment at each short stage (55/100 → 45, then 35/100 → 20)', async () => {
    const org = 'ms-cumulative'
    const parent = await makeParent(org)

    // Milling shed 45: survived 55 of 100 → child A for 45, re-milling (startAtPacking false).
    const a = await spawnStageMakeup(org, String(parent._id), 55, false, 'u')
    expect(a.ok).toBe(true)
    if (a.ok) { expect(a.units).toBe(45); expect(a.startStage).toBe('milling'); expect(a.shortId).toBe('SH-24a') }

    // Batch coding then shed 20 more: survived 35 cumulative → child B for only the further 20, drawing
    // already-milled flour (startAtPacking true). NOT another 65.
    const b = await spawnStageMakeup(org, String(parent._id), 35, true, 'u')
    expect(b.ok).toBe(true)
    if (b.ok) { expect(b.units).toBe(20); expect(b.startStage).toBe('packing'); expect(b.shortId).toBe('SH-24b') }

    const kids = await children(org, parent._id)
    expect(kids.map(k => k.get('targetUnits'))).toEqual([45, 20])          // balance = 65 total
    const p = await ProductionJob.findById(parent._id)
    expect(p!.get('makeupSpawnedUnits')).toBe(65)
    expect(p!.get('makeupChildJobIds').map(String)).toEqual(kids.map(k => String(k._id)))
    expect(String(p!.get('remainderJobId'))).toBe(String(kids[0]._id))     // first child, for owesMakeup

    // Both children ride the parent PO's tracker so they surface on Prepare Dispatch.
    const po = await PoDraft.findOne({ orgId: org, poNumber: 'PO-M' })
    for (const k of kids) expect(po!.get('createdJobIds').map(String)).toContain(String(k._id))
  })

  it('does not spawn when the stage produced the full target', async () => {
    const org = 'ms-full'
    const parent = await makeParent(org)
    const r = await spawnStageMakeup(org, String(parent._id), 100, true, 'u')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toBe('below_floor')
    expect(await ProductionJob.countDocuments({ orgId: org, parentJobId: parent._id })).toBe(0)
  })

  it('honours the one-unit floor: a sub-unit gap is ignored, exactly one unit is chased', async () => {
    const org = 'ms-floor'
    const parent = await makeParent(org)
    const tiny = await spawnStageMakeup(org, String(parent._id), 99.6, true, 'u')   // 0.4 short → rounds to 0
    expect(tiny.ok).toBe(false)
    expect(await ProductionJob.countDocuments({ orgId: org, parentJobId: parent._id })).toBe(0)

    const one = await spawnStageMakeup(org, String(parent._id), 99, true, 'u')       // 1 short → spawns 1
    expect(one.ok).toBe(true)
    if (one.ok) expect(one.units).toBe(1)
  })

  it('is idempotent: the same survived count called twice spawns one child', async () => {
    const org = 'ms-idem'
    const parent = await makeParent(org)
    const first = await spawnStageMakeup(org, String(parent._id), 60, false, 'u')
    const second = await spawnStageMakeup(org, String(parent._id), 60, false, 'u')
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(false)                                          // 40 already covered → increment 0
    expect(await ProductionJob.countDocuments({ orgId: org, parentJobId: parent._id })).toBe(1)
  })

  it('opts out of kg-only jobs with no unit target', async () => {
    const org = 'ms-nounit'
    const parent = await makeParent(org, { targetUnits: 0, packSizeGrams: 0 })
    const r = await spawnStageMakeup(org, String(parent._id), 10, false, 'u')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toBe('no_unit_target')
  })

  it('a makeup child that itself falls short spawns a grandchild (chaining converges)', async () => {
    const org = 'ms-chain'
    const parent = await makeParent(org)
    const a = await spawnStageMakeup(org, String(parent._id), 55, false, 'u')
    expect(a.ok).toBe(true)
    const childId = a.ok ? a.childJobId : ''
    // The 45-unit child mills short too (survives 40) → grandchild for 5, unique short code.
    const g = await spawnStageMakeup(org, childId, 40, false, 'u')
    expect(g.ok).toBe(true)
    if (g.ok) { expect(g.units).toBe(5); expect(await ProductionJob.exists({ orgId: org, parentJobId: childId })).toBeTruthy() }
  })
})

describe('completeTask wiring — a partial milling run spawns a makeup immediately', () => {
  beforeAll(async () => { await connectDB() })

  // Helper: a 100-unit (100kg) flour job with its (now packing-only) task graph, plus a standalone
  // miller_milling task inserted directly. Milling is no longer part of a NEW in-house job's graph
  // (production is plan-driven — packingOnlyWorkflow), but the miller_milling completion handler +
  // its makeup-spawn side effect (maybeSpawnStageMakeup in taskEngine.ts) still exist for in-flight
  // jobs, so this mirrors that shape rather than relying on createTasksForJob to produce the task.
  async function milledJob(org: string, shortId: string, poNumber: string, grainKg: number) {
    const parent = await ProductionJob.create({
      orgId: org, product: 'Atta', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-08-01'), createdBy: 'seed', poNumber, clientGstin: 'G1',
      clientName: 'Acme', clientSku: 'S1', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000,
      grainVariety: 'atta', shortId, productionMode: 'in_house',
    } as any)
    await createTasksForJob(String(parent._id), org, 'flour')
    const milling = await Task.create({
      orgId: org, jobId: parent._id, taskType: 'miller_milling', roleRequired: 'miller', sequence: 4,
      status: 'in_progress', dependsOn: [], assignedTo: 'miller-u', assignedToName: 'Miller', startedAt: new Date(),
    } as any)
    await MillRun.create({
      orgId: org, jobId: parent._id, equipmentId: new mongoose.Types.ObjectId(), millNumber: 1,
      status: 'done', hopperLoads: [{ kg: grainKg }], createdBy: 'miller',
    })
    await completeTask(String(milling._id), { milledTotalKg: grainKg }, 'miller-u', 'Miller')
    return parent
  }

  it('milling only 60kg of the 108kg grain needed spawns a 44-unit child', async () => {
    const org = 'ms-milling'
    // grainNeeded = 100 × (2 − 0.92) = 108kg → survived round(100 × 60/108) = 56 → short 44.
    const parent = await milledJob(org, 'SH-30', 'PO-MM', 60)
    const child = await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })
    expect(child).not.toBeNull()
    expect(child!.get('targetUnits')).toBe(44)
    const p = await ProductionJob.findById(parent._id)
    expect(p!.get('makeupSpawnedUnits')).toBe(44)
  })

  it('milling the FULL grain target spawns nothing (no phantom yield-rounding shortfall)', async () => {
    const org = 'ms-milling-full'
    // Loading exactly the 108kg grain the app asks for = full flour target → no makeup.
    const parent = await milledJob(org, 'SH-31', 'PO-MF', 108)
    expect(await ProductionJob.countDocuments({ orgId: org, parentJobId: parent._id })).toBe(0)
    const p = await ProductionJob.findById(parent._id)
    expect(p!.get('makeupSpawnedUnits') || 0).toBe(0)
  })
})

// Coding and labelling are the two parallel pouch-prep tracks; either falling short caps the fill, so
// both eagerly trigger a packing-side makeup (re-enabled per Tahsin 2026-07-31). Cumulative accounting
// in spawnStageMakeup dedupes so the tighter of the two — and the later terminal carton net — never
// double-spawn. (Caveat under review: front labels are generic/under-logged, so a partial label tally
// can fabricate a phantom; the packTally fill ≤ min(coded, labelled) gate stays as the backstop.)
describe('completeTask wiring — coding AND labelling each trigger a makeup', () => {
  beforeAll(async () => { await connectDB() })

  // Force `taskType` to in_progress (assigned) and complete it with `tallyCount` units.
  async function tallyAndComplete(
    org: string, jobId: mongoose.Types.ObjectId, taskType: string, tallyCount: number,
  ) {
    await PackTally.create({ orgId: org, jobId, taskType, count: tallyCount, addedBy: 'seed' })
    const t = await Task.findOne({ orgId: org, jobId, taskType })
    await Task.findByIdAndUpdate(t!._id, {
      $set: { status: 'in_progress', assignedTo: 'packer-u', assignedToName: 'Packer', startedAt: new Date() },
    })
    await completeTask(String(t!._id), { total: tallyCount, method: `${taskType}_logger` }, 'packer-u', 'Packer')
  }

  const makeParent = async (org: string) => {
    const parent = await ProductionJob.create({
      orgId: org, product: 'Atta', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-08-01'), createdBy: 'seed', poNumber: 'PO-L', clientGstin: 'G1',
      clientName: 'Acme', clientSku: 'S1', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000,
      grainVariety: 'atta', shortId: 'SH-98', productionMode: 'in_house',
    } as any)
    await createTasksForJob(String(parent._id), org, 'flour')
    return parent
  }

  it('a short coding stage (60 of 100) still spawns a 40-unit packing-start child', async () => {
    const org = 'ms-code-short'
    const parent = await makeParent(org)
    await tallyAndComplete(org, parent._id as mongoose.Types.ObjectId, 'packer_code_all_pouches', 60)
    const child = await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })
    expect(child).not.toBeNull()
    expect(child!.get('targetUnits')).toBe(40)
    expect((await ProductionJob.findById(parent._id))!.get('makeupSpawnedUnits')).toBe(40)
    // Packing-side loss (coded pouches short, not flour) → makeup starts at packing, not re-milling.
    // (The child's graph is packing-only — production is plan-driven — so no miller_milling task
    // exists at all, which trivially confirms the makeup never re-mills.)
    const millTask = await Task.findOne({ orgId: org, jobId: child!._id, taskType: 'miller_milling' })
    expect(millTask).toBeNull()
  })

  it('a short labelling stage (60 of 100, after coding all 100) spawns a 40-unit packing-start child', async () => {
    const org = 'ms-labels'
    const parent = await makeParent(org)
    // Coding runs FULL → no shortfall there.
    await tallyAndComplete(org, parent._id as mongoose.Types.ObjectId, 'packer_code_all_pouches', 100)
    expect(await ProductionJob.countDocuments({ orgId: org, parentJobId: parent._id })).toBe(0)
    // Labelling stops at 60 → labelling is a trigger, so the 40-unit balance spawns now (packing-start).
    await tallyAndComplete(org, parent._id as mongoose.Types.ObjectId, 'packer_apply_labels', 60)
    const child = await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })
    expect(child).not.toBeNull()
    expect(child!.get('targetUnits')).toBe(40)
    expect((await ProductionJob.findById(parent._id))!.get('makeupSpawnedUnits')).toBe(40)
    // Packing-only child graph — no miller_milling task exists at all, confirming no re-mill.
    const millTask = await Task.findOne({ orgId: org, jobId: child!._id, taskType: 'miller_milling' })
    expect(millTask).toBeNull()
  })

  it('the terminal box_and_carton net still spawns the balance when only 60 were actually cartoned', async () => {
    const org = 'ms-terminal'
    const parent = await makeParent(org)
    await tallyAndComplete(org, parent._id as mongoose.Types.ObjectId, 'packer_code_all_pouches', 100)
    await tallyAndComplete(org, parent._id as mongoose.Types.ObjectId, 'packer_apply_labels', 60)
    // Fill/carton was held to labelling (60) by the gate; the terminal completion books packedUnits=60.
    await tallyAndComplete(org, parent._id as mongoose.Types.ObjectId, 'packer_box_and_carton', 60)
    const child = await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })
    expect(child).not.toBeNull()
    expect(child!.get('targetUnits')).toBe(40)
    expect((await ProductionJob.findById(parent._id))!.get('makeupSpawnedUnits')).toBe(40)
  })
})

// A blend job's mix step is its flour-production stage (replaces milling+sieving). A short mix must
// spawn a re-mix makeup like a short milling run does — it was missing from the trigger.
describe('completeTask wiring — a short blend mix spawns a re-mix makeup', () => {
  beforeAll(async () => { await connectDB() })

  it('a blend outputting 60 of 100kg spawns a 40-unit child that re-mixes (not packing-start)', async () => {
    const org = 'ms-blend'
    await ProductConfig.create({
      orgId: org, productKey: 'pancake', productType: 'blend', blendRecipe: [], kgPerDrum: 0, updatedBy: 'seed',
    } as any)
    const parent = await ProductionJob.create({
      orgId: org, product: 'Pancake Mix', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-08-01'), createdBy: 'seed', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000,
      grainVariety: 'pancake', shortId: 'SH-BLD', productionMode: 'in_house',
    } as any)
    // Just the mix task (skip full blend-graph provisioning noise), assigned + in progress.
    const mix = await Task.create({
      orgId: org, jobId: parent._id, taskType: 'blender_blend_mix', roleRequired: 'packer',
      sequence: 4, status: 'in_progress', dependsOn: [], assignedTo: 'blender-u', startedAt: new Date(),
    } as any)
    // Blender mixed only 60 of the 100kg target (sievers/blenders enter kg directly).
    await SubLot.create({ orgId: org, jobId: parent._id, index: 0, kg: 60, quality: 'normal', createdBy: 'blender-u' } as any)

    await completeTask(String(mix._id), {}, 'blender-u', 'Blender')

    const child = await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })
    expect(child).not.toBeNull()
    expect(child!.get('targetUnits')).toBe(40)
    const p = await ProductionJob.findById(parent._id)
    expect(p!.get('makeupSpawnedUnits')).toBe(40)
    // No shared pool for a blend → the child must re-mix: its own mix task exists and isn't skipped.
    const childMix = await Task.findOne({ orgId: org, jobId: child!._id, taskType: 'blender_blend_mix' })
    expect(childMix).not.toBeNull()
    expect(childMix!.status).not.toBe('done')
  })
})
