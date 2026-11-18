import { withoutVoid } from './voidPos'
import RawMaterial from '../models/RawMaterial'
import PackingMaterial from '../models/PackingMaterial'
import MaterialPO from '../models/MaterialPO'
import PoDraft from '../models/PoDraft'
import PoCloseout from '../models/PoCloseout'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductConfig from '../models/ProductConfig'
import MaterialBom from '../models/MaterialBom'
import { dispatchedByPo, poKey } from './dispatchOps'
import { onHandByMaterial, onHandByRawMaterial } from './ledgerOnHand'
import {
  aggregateCoverage, resolveRecipe, toRecipeConfig,
  type DemandLine, type MaterialSpec, type BomLine,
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
  const [rawOnHand, packOnHand] = await Promise.all([
    onHandByRawMaterial(orgId),
    onHandByMaterial(orgId),
  ])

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
  const recipeByKey = new Map(configs.map(c => [c.productKey, toRecipeConfig(c)]))
  const boms = await MaterialBom.find({ orgId }).lean()
  const bomBySku = new Map(boms.map(b => [b.productSku, b]))

  // --- open POs -> what each still owes ---
  // A PO counts until it lapses: one past its ship date with goods still owed is the firmest demand there is. A PO with
  // no dispatchTargetDate can't be placed on the forecast horizon. poExpiryDate is optional, so unset means live.
  const pos = await PoDraft.find({
    orgId, status: { $in: ['review', 'created'] }, dispatchTargetDate: { $ne: null },
    $or: [{ poExpiryDate: null }, { poExpiryDate: { $gte: now } }],
  }).then(r => withoutVoid(orgId, r))
  const members = pos.flatMap(po => {
    const sourcePos = (po.get('sourcePos') as any[] | undefined) ?? []
    const gstin = po.get('clientGstin') as string
    const rows = sourcePos.length
      ? sourcePos.map(sp => ({ poNumber: sp.poNumber as string, clientGstin: (sp.clientGstin as string) ?? gstin, lines: (sp.lines as any[]) ?? [] }))
      : [{ poNumber: (po.get('poNumber') as string) ?? String(po._id), clientGstin: gstin, lines: (po.get('lines') as any[]) ?? [] }]
    return rows.filter(r => r.poNumber && String(r.poNumber).trim()).map(r => ({ ...r, po }))
  })
  const closed = new Set((await PoCloseout.find({ orgId }).select('poNumber clientGstin').lean() as any[]).map(c => `${c.poNumber}|${c.clientGstin}`))
  const openMembers = members.filter(m => !closed.has(`${m.poNumber}|${m.clientGstin}`))
  const dispatched = await dispatchedByPo(orgId, openMembers.map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin })))
  // The SKU master first: a SKU linked to its product after the PO came in has no recipe on the PO's own line.
  const mappings = await ClientSkuMapping.find({ orgId, clientSku: { $in: [...new Set(openMembers.flatMap(m => m.lines.map((l: any) => l.clientSku)))] } })
    .select('clientSku clientGstin grainVariety packSizeGrams').lean() as any[]
  const mappingFor = (sku: string, gstin: string) =>
    mappings.find(m => m.clientSku === sku && m.clientGstin === gstin) ?? mappings.find(m => m.clientSku === sku)

  const demands: DemandLine[] = []
  for (const m of openMembers) {
    const dueDate: Date = m.po.get('dispatchTargetDate') ?? now
    const runLines = (m.po.get('lines') as any[]) ?? []
    const sent = dispatched.get(poKey(m.poNumber, m.clientGstin)) ?? new Map<string, number>()
    const skuQty = new Map<string, number>()
    for (const l of m.lines) skuQty.set(l.clientSku, (skuQty.get(l.clientSku) ?? 0) + (Number(l.qty) || 0))
    for (const [sku, qty] of skuQty) {
      // Stock already came off when goods shipped, so only what is still unshipped draws on it.
      const remainingUnits = Math.max(0, qty - (sent.get(sku) ?? 0))
      if (remainingUnits <= 0) continue
      const runLine = runLines.find(l => l.clientSku === sku)
      const mapping = mappingFor(sku, m.clientGstin)
      const productKey = mapping?.grainVariety ?? runLine?.grainVariety
      const cfg = productKey ? recipeByKey.get(productKey) : undefined
      const bom = bomBySku.get(sku)
      const bomLines: BomLine[] = bom ? bom.lines.filter((bl: any) => bl.isDefault !== false).map((bl: { materialId: unknown; qty: unknown }) => ({
        inputId: String(bl.materialId), qtyPerUnit: Number(bl.qty), unitsNeeding: remainingUnits,
      })) : []
      demands.push({
        poNumber: m.poNumber, dueDate, remainingUnits,
        packSizeGrams: Number(mapping?.packSizeGrams ?? runLine?.packSizeGrams ?? 0),
        recipe: cfg ? resolveRecipe(cfg, rawIdByVariety, recipeByKey) : [], bomLines,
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
