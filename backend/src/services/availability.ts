// Single source of truth for on-hand-vs-required across raw grain, intermediate flour, and packing
// materials. Pure helpers (below) are unit-tested without a DB; the async orchestrators (Task 3)
// compose them with the existing on-hand derivations.

// Grain needed to yield `flourTargetKg`, markup form: add the loss fraction (1 − yield) as markup.
// 0.92 yield → ×1.08 → 1000 kg flour needs 1080 kg grain.
export function requiredGrainKg(flourTargetKg: number, yieldPct: number): number {
  const loss = 1 - yieldPct
  return flourTargetKg * (1 + loss)
}

// Flour (kg) a packing job consumes: units × packSize.
export function requiredFlourKg(targetUnits: number, packSizeGrams: number): number {
  return (targetUnits * packSizeGrams) / 1000
}

// Max whole units producible right now: floor(onHand / perUnit) per input, min across inputs.
// Empty input list or any zero-stock binding input → 0.
export function capacityUnits(reqs: { onHand: number; perUnit: number }[]): number {
  if (!reqs.length) return 0
  return Math.min(...reqs.map(r => (r.perUnit > 0 ? Math.floor(r.onHand / r.perUnit) : 0)))
}

// ── Async orchestrators ──────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose'
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import MaterialLedger from '../models/MaterialLedger'
import PackTally from '../models/PackTally'
import { computeOnHand, categoriesForTask } from './materials'
import { computeStock } from './stock'

export type Shortage = {
  kind: 'packing' | 'flour' | 'grain'
  refId: string; name: string; required: number; onHand: number; deficit: number
}
export interface TaskAvailability { maxUnits: number; remaining: number; shortages: Shortage[] }

export interface GatedJob {
  _id: unknown; clientSku?: string | null; targetUnits?: number | null
  grainVariety?: string | null; packSizeGrams?: number | null
}

// Live availability for one gated packing task: how many units can be made now (maxUnits), how many
// are still owed (remaining = targetUnits − already-tallied), and which inputs are short for the
// remainder. Inputs = the BOM materials this step physically consumes (categoriesForTask), plus the
// intermediate flour bound at the fill step.
export async function evaluateTask(orgId: string, job: GatedJob, taskType: string): Promise<TaskAvailability> {
  const categories = categoriesForTask(taskType)
  const targetUnits = Number(job.targetUnits) || 0
  const sku = job.clientSku ?? undefined

  const inputs: { kind: 'packing' | 'flour'; refId: string; name: string; perUnit: number; onHand: number }[] = []

  if (sku && categories.length) {
    const [bom, packMats, packDeltas] = await Promise.all([
      MaterialBom.findOne({ orgId, productSku: sku }).lean(),
      PackingMaterial.find({ orgId }).select('name category').lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
    ])
    const matMeta = new Map(packMats.map(m => [String(m._id), { name: m.name as string, category: m.category as string }]))
    const onHandByMat = computeOnHand(packDeltas.map(d => ({ materialId: String(d.materialId), delta: d.delta as number })))
    const lines = (bom?.lines as Array<{ materialId: unknown; qty: number }> | undefined) ?? []
    for (const line of lines) {
      const id = String(line.materialId)
      const meta = matMeta.get(id)
      if (!meta || !categories.includes(meta.category)) continue
      inputs.push({ kind: 'packing', refId: id, name: meta.name, perUnit: Number(line.qty) || 0, onHand: onHandByMat[id] ?? 0 })
    }
  }

  // Fill step also consumes intermediate flour of the job's variety.
  if (taskType === 'packer_fill_pouches' && job.grainVariety && job.packSizeGrams) {
    const stock = await computeStock(orgId)
    const flourOnHand = stock[job.grainVariety]?.onHand ?? 0
    inputs.push({ kind: 'flour', refId: job.grainVariety, name: job.grainVariety, perUnit: Number(job.packSizeGrams) / 1000, onHand: flourOnHand })
  }

  const tallies = await PackTally.find({ orgId, jobId: job._id as mongoose.Types.ObjectId, taskType }).select('count').lean()
  const packedSoFar = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
  const remaining = Math.max(0, targetUnits - packedSoFar)

  const maxUnits = capacityUnits(inputs.map(i => ({ onHand: i.onHand, perUnit: i.perUnit })))
  const shortages: Shortage[] = []
  for (const i of inputs) {
    const required = remaining * i.perUnit
    if (i.onHand < required) {
      shortages.push({ kind: i.kind, refId: i.refId, name: i.name, required, onHand: i.onHand, deficit: required - i.onHand })
    }
  }
  return { maxUnits, remaining, shortages }
}
