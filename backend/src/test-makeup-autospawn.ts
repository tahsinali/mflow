import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoDraft from './models/PoDraft'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

// A completed job that produced 60 of 100 ordered (40 short), with a draft challan dispatching its 60.
async function setupShortJob(org: string, poNumber: string) {
  const parent = await ProductionJob.create({
    orgId: org, product: 'Atta', productCategory: 'flour', qty: 100, unit: 'kg',
    deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber, clientGstin: 'G1', clientName: 'Acme',
    clientSku: 'S1', status: 'completed', packedUnits: 60, targetUnits: 100, shortfallUnits: 40, packSizeGrams: 1000,
    grainVariety: 'atta', unitSellPrice: 100, hsn: '1101', gstRate: 5,
    sourceAllocations: [{ poNumber, clientGstin: 'G1', units: 100 }],
  })
  await PoDraft.create({
    orgId: org, poNumber, clientGstin: 'G1', clientName: 'Acme', status: 'created', createdBy: 'seed',
    createdJobIds: [parent._id], lines: [{ clientSku: 'S1', qty: 100, jobId: parent._id, packSizeGrams: 1000 }],
  })
  const challan = await Challan.create({
    orgId: org, clientGstin: 'G1', poNumbers: [poNumber], status: 'draft', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: parent._id, clientSku: 'S1', dispatchedUnits: 60, unitSellPrice: 100, gstRate: 5, hsn: '1101' }],
  })
  return { parent, challan }
}

// Dispatch does not create production. A shortfall is a production fact, reported by the stage that
// fell short — every quantity-bearing stage spawns its own balance child eagerly, and the terminal
// packing stage (never consolidated, so it always runs) feeds the cumulative core exactly the number
// this route used to. Dispatch only records the state of what was produced.
describe('dispatch finalize never spawns a makeup child', () => {
  beforeAll(async () => { await connectDB() })

  it('does NOT spawn even when the job is short and close is UNCHECKED', async () => {
    const org = await makeOrg()
    const { parent, challan } = await setupShortJob(org, 'PO-A')
    const r = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], close: false, externalInvoiceNo: 'INV-1' })
    expect(r.status).toBe(200)
    expect(await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })).toBeNull()
    // ...and the parent's makeup accounting is left exactly as production left it.
    const p = await ProductionJob.findById(parent._id)
    expect(p!.get('remainderJobId') ?? null).toBeNull()
    expect(Number(p!.get('makeupSpawnedUnits')) || 0).toBe(0)
  })

  // The reason removal mattered, not just tidiness: voidMakeupChild DECREMENTS makeupSpawnedUnits, so
  // re-running the dispatch-time spawn pushed the increment positive again and rebuilt the very child
  // a manager had deliberately killed — with no user action that would explain its return.
  it('does not resurrect a makeup child a manager voided', async () => {
    const org = await makeOrg()
    const { parent, challan } = await setupShortJob(org, 'PO-E')
    // A makeup for the 40 was spawned by the packing stage, then voided by a manager: the child is
    // cancelled and the parent's accounting has been reversed back to 0.
    const voided = await ProductionJob.create({
      orgId: org, product: 'Atta', productCategory: 'flour', qty: 40, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', clientSku: 'S1',
      status: 'cancelled', targetUnits: 40, parentJobId: parent._id,
    })
    await ProductionJob.findByIdAndUpdate(parent._id, { makeupSpawnedUnits: 0, makeupChildJobIds: [] })

    const r = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], close: false, externalInvoiceNo: 'INV-1' })
    expect(r.status).toBe(200)
    // The voided child is still the ONLY child, and still cancelled — nothing was rebuilt.
    const children = await ProductionJob.find({ orgId: org, parentJobId: parent._id }).lean()
    expect(children).toHaveLength(1)
    expect(String(children[0]._id)).toBe(String(voided._id))
    expect(children[0].status).toBe('cancelled')
  })

  it('does NOT spawn when the PO is closed short (close CHECKED)', async () => {
    const org = await makeOrg()
    const { parent, challan } = await setupShortJob(org, 'PO-B')
    const r = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], close: true, externalInvoiceNo: 'INV-1' })
    expect(r.status).toBe(200)
    expect(await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })).toBeNull()
  })

  it('does NOT spawn for a PO listed in closePoNumbers (per-PO close)', async () => {
    const org = await makeOrg()
    const { parent, challan } = await setupShortJob(org, 'PO-D')
    const r = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], closePoNumbers: ['PO-D'], externalInvoiceNo: 'INV-1' })
    expect(r.status).toBe(200)
    expect(await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })).toBeNull()
  })

  it('does NOT spawn when the job produced its full order (no shortfall)', async () => {
    const org = await makeOrg()
    const parent = await ProductionJob.create({
      orgId: org, product: 'Atta', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-C', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'completed', packedUnits: 100, targetUnits: 100, shortfallUnits: 0, packSizeGrams: 1000,
      grainVariety: 'atta', unitSellPrice: 100, hsn: '1101', gstRate: 5,
      sourceAllocations: [{ poNumber: 'PO-C', clientGstin: 'G1', units: 100 }],
    })
    await PoDraft.create({
      orgId: org, poNumber: 'PO-C', clientGstin: 'G1', clientName: 'Acme', status: 'created', createdBy: 'seed',
      createdJobIds: [parent._id], lines: [{ clientSku: 'S1', qty: 100, jobId: parent._id, packSizeGrams: 1000 }],
    })
    const challan = await Challan.create({
      orgId: org, clientGstin: 'G1', poNumbers: ['PO-C'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: parent._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5, hsn: '1101' }],
    })
    const r = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], close: false, externalInvoiceNo: 'INV-1' })
    expect(r.status).toBe(200)
    expect(await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })).toBeNull()
  })
})
