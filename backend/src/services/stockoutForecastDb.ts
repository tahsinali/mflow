import RawMaterial from '../models/RawMaterial'
import PackingMaterial from '../models/PackingMaterial'
import RawMaterialLedger from '../models/RawMaterialLedger'
import MaterialLedger from '../models/MaterialLedger'
import MaterialPO from '../models/MaterialPO'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import ProductConfig from '../models/ProductConfig'
import MaterialBom from '../models/MaterialBom'
import PackTally from '../models/PackTally'
import { computeOnHandByMaterial } from './rawStock'
import { computeOnHand, consumptionStageForCategory } from './materials'
import {
  aggregateCoverage, resolveRecipe,
  type DemandLine, type MaterialSpec, type RecipeConfig, type BomLine,
  type CoverageMaterialRow, type CoverageShortLine,
} from './stockoutForecast'

// Wire shape: identical to the engine result except PO due dates are ISO strings for JSON transport.
export interface CoveragePoWire { poNumber: string; dueDate: string; fulfillable: boolean; shortLines: CoverageShortLine[] }
export interface CoverageWire { materials: CoverageMaterialRow[]; pos: CoveragePoWire[] }

export async function computeCoverage(orgId: string, now: Date): Promise<CoverageWire> {
  // --- materials + on-hand ---
  const [raws, packs] = await Promise.all([
    RawMaterial.find({ orgId, active: true }).lean(),
    PackingMaterial.find({ orgId, active: true }).lean(),
  ])
  const [rawLedgers, matLedgers] = await Promise.all([
    RawMaterialLedger.find({ orgId }).select('rawMaterialId delta').lean(),
    MaterialLedger.find({ orgId }).select('materialId delta').lean(),
  ])
  const rawOnHand = computeOnHandByMaterial(rawLedgers.map(l => ({ rawMaterialId: String(l.rawMaterialId), delta: l.delta })))
  const packOnHand = computeOnHand(matLedgers.map(l => ({ materialId: String(l.materialId), delta: l.delta })))

  const materials: MaterialSpec[] = [
    ...raws.map(r => ({
      inputId: String(r._id), name: r.name,
      category: (r.category === 'additive' ? 'additive' : r.category === 'other' ? 'repack' : 'grain') as MaterialSpec['category'],
      typeLabel: (r.category === 'additive' ? 'additive' : r.category === 'other' ? 'repack' : 'raw grain'),
      onHand: rawOnHand[String(r._id)] ?? 0, floor: r.redThreshold ?? 0, leadTimeDays: r.leadTimeDays ?? 0,
    })),
    ...packs.map(p => ({
      inputId: String(p._id), name: p.name, category: 'packing' as const,
      // granular packing type — e.g. 'front label', 'back label', 'jar', 'printed pouch'
      typeLabel: String(p.category ?? 'packing material').replace(/_/g, ' '),
      onHand: packOnHand[String(p._id)] ?? 0, floor: p.redThreshold ?? 0, leadTimeDays: p.leadTimeDays ?? 0,
    })),
  ]

  // --- lookup maps for recipe resolution ---
  const rawIdByVariety: Record<string, string> = {}
  for (const r of raws) if (r.varietyKey) rawIdByVariety[r.varietyKey] = String(r._id)
  const configs = await ProductConfig.find({ orgId }).lean()
  const cfgByKey = new Map(configs.map(c => [c.productKey, c]))
  const boms = await MaterialBom.find({ orgId }).lean()
  const bomBySku = new Map(boms.map(b => [b.productSku, b]))
  // packing material id → category, so each BOM line can be netted at its own consumption stage
  const packCatById = new Map(packs.map(p => [String(p._id), String(p.category ?? '')]))

  // --- open POs with a future delivery target → demand lines ---
  // Filter on the load-bearing dispatchTargetDate (the delivery date the schedule is built from),
  // NOT poExpiryDate: expiry is optional/cosmetic, so keying off it silently dropped every PO with no
  // expiry set. A PO with no dispatchTargetDate can't be placed on the forecast horizon anyway.
  const pos = await PoDraft.find({ orgId, status: { $in: ['review', 'created'] }, dispatchTargetDate: { $gt: now } }).lean()
  const jobs = await ProductionJob.find({ orgId }).select('_id clientSku packedUnits').lean()
  // Per-SKU production progress at two stages. Labels are deducted from stock at CODING, containers at
  // PACKING — so each material must be netted by the count at its own stage or on-hand double-counts.
  const packedBySku = new Map<string, number>()
  const skuByJobId = new Map<string, string | null>()
  for (const j of jobs) {
    skuByJobId.set(String(j._id), j.clientSku ?? null)
    if (j.clientSku) packedBySku.set(j.clientSku, (packedBySku.get(j.clientSku) ?? 0) + (j.packedUnits ?? 0))
  }
  const codedTallies = await PackTally.find({ orgId, taskType: 'packer_code_all_pouches' }).select('jobId count').lean()
  const codedBySku = new Map<string, number>()
  for (const t of codedTallies as { jobId: unknown; count: unknown }[]) {
    const sku = skuByJobId.get(String(t.jobId))
    if (sku) codedBySku.set(sku, (codedBySku.get(sku) ?? 0) + (Number(t.count) || 0))
  }

  const demands: DemandLine[] = []
  for (const po of pos) {
    const dueDate: Date = po.dispatchTargetDate ?? now
    for (const line of (po.lines ?? [])) {
      const remainingUnits = Math.max(0, Number(line.qty ?? 0) - (packedBySku.get(line.clientSku) ?? 0))
      if (remainingUnits <= 0) continue
      const cfg = line.grainVariety ? cfgByKey.get(line.grainVariety) : undefined
      let recipe: ReturnType<typeof resolveRecipe> = []
      if (cfg) {
        const recipeCfg: RecipeConfig = {
          productType: cfg.productType as RecipeConfig['productType'],
          yieldPct: cfg.yieldPct ?? 0.92,
          rawMaterialId: cfg.rawMaterialId ? String(cfg.rawMaterialId) : null,
          milledRecipe: (cfg.milledRecipe ?? []).map((g: { rawMaterialId: unknown; fraction: number }) => ({
            rawMaterialId: String(g.rawMaterialId), fraction: g.fraction,
          })),
          blendRecipe: (cfg.blendRecipe ?? []).map((b: { kind: string; ref: string; fraction: number }) => ({
            kind: b.kind as 'intermediate' | 'grain' | 'repack' | 'additive', ref: b.ref, fraction: b.fraction,
          })),
        }
        recipe = resolveRecipe(recipeCfg, rawIdByVariety)
      }
      const bom = bomBySku.get(line.clientSku)
      const orderedUnits = Number(line.qty ?? 0)
      const bomLines: BomLine[] = bom ? bom.lines.map((bl: { materialId: unknown; qty: unknown }) => {
        const mid = String(bl.materialId)
        const stage = consumptionStageForCategory(packCatById.get(mid) ?? '')
        const consumed = stage === 'coded' ? (codedBySku.get(line.clientSku) ?? 0) : (packedBySku.get(line.clientSku) ?? 0)
        return { inputId: mid, qtyPerUnit: Number(bl.qty), unitsNeeding: Math.max(0, orderedUnits - consumed) }
      }) : []
      demands.push({
        poNumber: po.poNumber ?? String(po._id), dueDate,
        remainingUnits, packSizeGrams: Number(line.packSizeGrams ?? 0),
        recipe, bomLines,
      })
    }
  }

  // --- incoming supply already on order (placed material POs, not yet fully received) ---
  // "Placed" = with a vendor: approved/sent/partially_received (draft/pending_approval aren't ordered
  // yet). Grouped by lines.materialId, which are the same RawMaterial/PackingMaterial _ids used as the
  // coverage rows' inputId, so attaching by inputId just works (whitelabel/consumable ids won't match).
  const placedPos = await MaterialPO.find({
    orgId, status: { $in: ['approved', 'sent', 'partially_received'] },
  }).select('poNumber lines').lean()
  const onOrderByMat: Record<string, number> = {}
  const onOrderPosByMat: Record<string, Set<string>> = {}
  for (const po of placedPos as { poNumber?: string; lines?: { materialId: unknown; qtyOrdered?: number; qtyReceived?: number }[] }[]) {
    for (const l of (po.lines ?? [])) {
      const remaining = Math.max(0, Number(l.qtyOrdered ?? 0) - Number(l.qtyReceived ?? 0))
      if (remaining <= 0) continue
      const id = String(l.materialId)
      onOrderByMat[id] = (onOrderByMat[id] ?? 0) + remaining
      ;(onOrderPosByMat[id] ??= new Set()).add(po.poNumber ?? '')
    }
  }

  const result = aggregateCoverage({ demands, materials })
  return {
    materials: result.materials.map(m => ({
      ...m,
      onOrder: onOrderByMat[m.inputId] ?? 0,
      onOrderPos: onOrderPosByMat[m.inputId] ? Array.from(onOrderPosByMat[m.inputId]).filter(Boolean).sort() : [],
    })),
    pos: result.pos.map(p => ({ poNumber: p.poNumber, dueDate: p.dueDate.toISOString(), fulfillable: p.fulfillable, shortLines: p.shortLines })),
  }
}
