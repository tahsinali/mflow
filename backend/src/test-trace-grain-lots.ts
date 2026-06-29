import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { assembleTrace } from './services/traceAssembly'
import { makeJob, makeRawMaterial } from './test/http'

// The trace's backward leg: from a finished batch, surface the physical grain lot(s) it consumed
// (joined from RawMaterialLedger consumption rows + GrainLot), not just the variety string.

const ORG = 'org-trace-grain'

beforeAll(async () => { await connectDB() })

describe('assembleTrace — consumed grain lots', () => {
  it('reports the lot id, kg consumed, and receipt details for a milled batch', async () => {
    const raw = await makeRawMaterial(ORG, { varietyKey: 'sharbati', name: 'Sharbati Wheat' })
    const job = await makeJob(ORG, { batchCode: 'TR-GRAIN-1', shortId: 'TRG-1', grainVariety: 'sharbati' })
    await GrainLot.create({
      orgId: ORG, rawMaterialId: raw._id, lotId: 'GRN-WH-TEST', qtyReceived: 5000,
      supplierBatchRef: 'VEND-LOT-9', receivedAt: new Date('2026-06-24'), receivedBy: 'seed',
    })
    // milling deducted 2,580 kg from that lot for this job (consumption deltas are negative)
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: 'GRN-WH-TEST', delta: -2580, reason: 'consumption', jobId: job._id, createdBy: 'seed' })

    const trace = await assembleTrace(ORG, 'TR-GRAIN-1')
    expect(trace).not.toBeNull()
    expect(trace!.grain.lotTracked).toBe(true)
    expect(trace!.grain.lots).toHaveLength(1)
    expect(trace!.grain.lots[0]).toMatchObject({
      lotId: 'GRN-WH-TEST', kg: 2580, supplierBatchRef: 'VEND-LOT-9',
    })
  })

  it('reports no lots (lotTracked false) for a batch with no grain consumption', async () => {
    await makeJob(ORG, { batchCode: 'TR-GRAIN-2', shortId: 'TRG-2', grainVariety: 'ragi' })
    const trace = await assembleTrace(ORG, 'TR-GRAIN-2')
    expect(trace!.grain.lotTracked).toBe(false)
    expect(trace!.grain.lots).toHaveLength(0)
  })
})
