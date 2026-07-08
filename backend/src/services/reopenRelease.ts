import PackTally from '../models/PackTally'
import MaterialLedger from '../models/MaterialLedger'
import SubLotLedger from '../models/SubLotLedger'
import RawMaterialLedger from '../models/RawMaterialLedger'
import { consumptionDeltas } from './materials'

// Write compensating ledger rows that RETURN the packing materials a single tally consumed. Used both
// when a packer deletes a tally (correction) and when a task is reopened. Non-fatal to callers.
export async function reverseTallyMaterials(tally: any, orgId: string, userId: string): Promise<void> {
  const used = (tally.get('materialsUsed') as { materialId: unknown; qtyPerUnit: number }[] | undefined) ?? []
  const count = Number(tally.get('count')) || 0
  if (!used.length || count <= 0) return
  const deltas = consumptionDeltas(used.map(u => ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) })), count)
  // consumptionDeltas are negative (consumption); negate to return the stock.
  await MaterialLedger.insertMany(deltas.map(d => ({
    orgId, materialId: d.materialId, delta: -d.delta, reason: 'adjustment',
    jobId: tally.get('jobId'), note: 'tally/reopen release', createdBy: userId,
  })))
}

// Release everything a completed task consumed so that re-completing it re-consumes cleanly (no
// double-count). Covers the reopenable consumers: packing materials (via the task's tallies), the
// intermediate-flour draw (SubLotLedger, keyed by taskId), and raw-grain milling (idempotent per job).
export async function releaseTaskConsumption(task: any, userId: string): Promise<void> {
  const orgId = task.orgId as string
  const jobId = task.jobId
  const taskType = task.taskType as string

  // Packing materials: reverse each of this task's tallies, then clear them (fresh start on re-log).
  const tallies = await PackTally.find({ orgId, jobId, taskType })
  for (const t of tallies) await reverseTallyMaterials(t, orgId, userId)
  await PackTally.deleteMany({ orgId, jobId, taskType })

  // Intermediate-flour draw this task booked (drawIntermediateFefo is idempotent per job+reason, keyed
  // by taskId) — deleting its ledger rows returns the flour to the pool so re-completion re-draws.
  await SubLotLedger.deleteMany({ orgId, taskId: task._id })

  // Raw-grain milling draw (consumeInHouseMilling is idempotent per job+reason) — delete so re-milling
  // re-consumes from the declared lots.
  if (taskType === 'miller_milling') {
    await RawMaterialLedger.deleteMany({ orgId, jobId, reason: 'consumption' })
  }
}
