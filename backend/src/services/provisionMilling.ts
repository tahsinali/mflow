import ProductionJob from '../models/ProductionJob'
import ProductConfig from '../models/ProductConfig'
import { computeStock } from './stock'
import { assignShortId } from './shortId'

// For a blend job, create a milling-only job for each intermediate component flour that is short
// (component demand > current pool). Minimal: create-on-shortfall, dedupe against open milling-only
// jobs, milling job inherits the blend's deadline. Grain gross-up happens later via consumeInHouseMilling.
// NOTE: caller must invoke createTasksForJob on each returned job id. (Kept out of here to avoid an
// import cycle with taskEngine — the hook in createTasksForJob wires the tasks.)
export async function provisionBlendComponents(
  orgId: string, blendJobId: string, userId: string,
): Promise<{ created: string[] }> {
  const blend = await ProductionJob.findById(blendJobId).lean()
  if (!blend?.grainVariety) return { created: [] }
  const cfg = await ProductConfig.findOne({ orgId, productKey: blend.grainVariety }).select('productType blendRecipe').lean() as
    { productType?: string; blendRecipe?: { kind: string; ref: string; fraction: number }[] } | null
  if (cfg?.productType !== 'blend') return { created: [] }
  const recipe = cfg.blendRecipe ?? []
  const outputKg = Number(blend.qty) || 0
  if (outputKg <= 0) return { created: [] }

  const stock = await computeStock(orgId)
  const created: string[] = []
  for (const c of recipe) {
    // 'grain' (composite, milled to order) + 'intermediate' both draw the pool first and mill the
    // shortfall; 'additive' is drawn from lots at the mix step, never milled.
    if ((c.kind !== 'intermediate' && c.kind !== 'grain') || c.fraction <= 0) continue
    const demand = outputKg * c.fraction
    const onHand = stock[c.ref]?.onHand ?? 0
    const shortfall = demand - onHand
    if (shortfall <= 0) continue
    // Dedupe: 'intermediate' is deduped GLOBALLY (one open milling job per variety). 'grain' is deduped
    // PER-COMPOSITE (idempotent for this blend), so distinct composites each get their own grain job —
    // they consolidate by variety on the run card at completion.
    const existing = c.kind === 'grain'
      ? await ProductionJob.exists({ orgId, millingOnly: true, grainVariety: c.ref, provisionedFor: blendJobId })
      : await ProductionJob.exists({ orgId, millingOnly: true, grainVariety: c.ref, status: { $in: ['pending', 'in_progress'] } })
    if (existing) continue
    const shortId = await assignShortId(orgId, c.ref)
    const job = await ProductionJob.create({
      orgId, shortId, product: `Milling: ${c.ref}`, productCategory: 'flour',
      qty: shortfall, unit: 'kg', grainVariety: c.ref,
      deliveryDeadline: blend.deliveryDeadline, productionMode: 'in_house',
      millingOnly: true, priority: (blend as any).priority ?? 'normal', createdBy: userId,
      ...(c.kind === 'grain' ? { provisionedFor: blendJobId } : {}),
    })
    created.push(String(job._id))
  }
  return { created }
}
