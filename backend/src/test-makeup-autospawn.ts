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

describe('dispatch finalize auto-spawns makeup for the un-produced remainder', () => {
  beforeAll(async () => { await connectDB() })

  it('spawns a makeup child when close is UNCHECKED and the job is short', async () => {
    const org = await makeOrg()
    const { parent, challan } = await setupShortJob(org, 'PO-A')
    const r = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], close: false, externalInvoiceNo: 'INV-1' })
    expect(r.status).toBe(200)
    const child = await ProductionJob.findOne({ orgId: org, parentJobId: parent._id })
    expect(child).not.toBeNull()
    expect(child!.get('targetUnits')).toBe(40)           // the 40-unit shortfall
    const p = await ProductionJob.findById(parent._id)
    expect(String(p!.get('remainderJobId'))).toBe(String(child!._id)) // parent linked to child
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
