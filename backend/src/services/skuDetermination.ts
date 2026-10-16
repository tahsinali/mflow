import Anthropic from '@anthropic-ai/sdk'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductConfig from '../models/ProductConfig'
import ConfigAuditLog from '../models/ConfigAuditLog'
import MaterialBom from '../models/MaterialBom'
import SystemFlag from '../models/SystemFlag'
import { emitFlag } from './flags'
import type { ProductionMode } from '../workflows/flour'
import { modeForDescription } from '../config/productionModes'

export type PackForm = 'pouch' | 'jar' | 'carton'

// Pure: pull pack size (grams) + form from a (often mangled) PO line description.
// Handles "1 kg", "1kg", "5kg", "100g", "400.0 g", and the broken NOICE form "5.0 k g".
export function parsePackSize(description: string): { grams: number | null; form: PackForm } {
  const s = description.toLowerCase()
  const form: PackForm = /\bjar\b/.test(s) ? 'jar' : 'pouch'
  // Repair the broken "<num> k g" → "<num>kg" so the kg matcher catches it.
  const norm = s.replace(/(\d[\d.]*)\s*k\s*g\b/g, '$1kg')
  const kg = [...norm.matchAll(/(\d+(?:\.\d+)?)\s*kg\b/g)]
  const g = [...norm.matchAll(/(\d+(?:\.\d+)?)\s*g\b/g)]
  let grams: number | null = null
  if (kg.length) grams = Math.round(parseFloat(kg[kg.length - 1][1]) * 1000)
  else if (g.length) grams = Math.round(parseFloat(g[g.length - 1][1]))
  return { grams, form }
}

export interface ProposedMapping {
  grainVariety: string | null
  productLabel: string
  packSizeGrams: number | null
  packForm: PackForm
  productionMode: ProductionMode
}

// Propose internal fields for an unknown SKU from its description. Pack size/form come from the
// pure parser; grain variety + mode come from Claude (degrades to a safe heuristic with no key).
export async function proposeMapping(description: string): Promise<ProposedMapping> {
  const { grams, form } = parsePackSize(description)
  const configMode = modeForDescription(description) // config wins over the LLM when it matches
  const fallback: ProposedMapping = {
    grainVariety: null, productLabel: description.trim().replace(/\s+/g, ' ').slice(0, 80),
    packSizeGrams: grams, packForm: form, productionMode: configMode ?? 'in_house',
  }
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return fallback

  const prompt = `You map a flour-mill purchase-order line to internal production fields.
Return ONLY a JSON object: {"grainVariety": string|null, "productLabel": string, "productionMode": "in_house"|"outsourced"|"repack"}.
Rules:
- grainVariety = the milled grain, lowercase hyphenated (e.g. "sharbati","ragi","khapli","wheat","bajra","jowar","multigrain","besan","maida","sooji"); null for non-milled items.
- productionMode: "in_house" for atta/flour and mixes we mill/make ourselves (incl. sattu, besan, chilla/pancake mixes); "repack" for bulk goods received loose and repacked in-house — ground spices (haldi/turmeric, chili, coriander/dhaniya, garam masala, cumin/jeera, sabudana); "outsourced" for finished goods bought already packed and only resold (makhana).
- productLabel = a short clean name, e.g. "Sharbati Atta".
PO line description (may be garbled): "${description.replace(/"/g, "'")}"`

  try {
    const client = new Anthropic({ apiKey })
    const resp = await client.messages.create({
      model: 'claude-haiku-4-5', max_tokens: 200,
      messages: [{ role: 'user', content: prompt }],
    })
    const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
    const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    const llmMode: ProductionMode = ['in_house', 'outsourced', 'repack'].includes(json.productionMode) ? json.productionMode : 'in_house'
    return {
      grainVariety: json.grainVariety ?? null,
      productLabel: (json.productLabel as string)?.trim() || fallback.productLabel,
      packSizeGrams: grams, packForm: form,
      productionMode: configMode ?? llmMode, // config rule wins; else Claude's guess
    }
  } catch (e) {
    console.error('[sku propose] LLM failed, using heuristic', e)
    return fallback
  }
}

export async function lookupMapping(orgId: string, clientGstin: string, clientSku: string) {
  return ClientSkuMapping.findOne({ orgId, clientGstin, clientSku })
}

// In-house jobs need a ProductConfig (kg/drum, PSD) for the variety; outsourced/repack don't.
export async function needsProductConfig(orgId: string, grainVariety: string | null, mode: ProductionMode): Promise<boolean> {
  if (mode !== 'in_house' || !grainVariety) return false
  const cfg = await ProductConfig.findOne({ orgId, productKey: grainVariety })
  return !cfg
}

// A GSTIN is 2-digit state + 10-char PAN + entity/check chars. Same PAN = the same company registered
// in another state (Blinkit BLR 29AAFCG9846E… / HYD 36AAFCG9846E…).
export const panOf = (gstin: string): string | null =>
  /^\d{2}[A-Z0-9]{10}/i.test(gstin) ? gstin.slice(2, 12).toUpperCase() : null

// A confirmed mapping for the same clientSku under another GSTIN of the same company. Prefers one that
// carries a catalog code, then the most recently confirmed.
export async function siblingMapping(orgId: string, clientGstin: string, clientSku: string) {
  const pan = panOf(clientGstin)
  if (!pan) return null
  const cands = await ClientSkuMapping.find({ orgId, clientSku, status: 'confirmed', clientGstin: { $ne: clientGstin } }).lean() as any[]
  const same = cands.filter(c => panOf(String(c.clientGstin)) === pan)
  same.sort((a, b) => Number(!!b.ourSku) - Number(!!a.ourSku) || +new Date(b.confirmedAt ?? 0) - +new Date(a.confirmedAt ?? 0))
  return same[0] ?? null
}

const SIBLING_FIELDS = ['ourSku', 'grainVariety', 'productLabel', 'shortLabel', 'packSizeGrams', 'packForm', 'productionMode',
  'nlc', 'mrp', 'sellingPrice', 'gstRate', 'noiceSkuCode'] as const

// A confirmed mapping answers every open new_sku flag for that (client GSTIN, SKU). Called from each
// confirm path so the "needs confirmation" list empties as SKUs are confirmed, instead of piling up.
export async function resolveNewSkuFlags(orgId: string, clientGstin: string, clientSku: string, by: string): Promise<void> {
  await SystemFlag.updateMany(
    { orgId, type: 'new_sku', status: 'open', 'payload.clientGstin': clientGstin, 'payload.clientSku': clientSku },
    { $set: { status: 'resolved', resolvedBy: by, resolvedAt: new Date() } },
  )
}

// Resolve one PO line: confirmed mapping → return it; otherwise propose, upsert a pending mapping,
// and emit new_sku (+ needs_product_config when a new in-house variety has no ProductConfig).
export async function determineLine(
  orgId: string, clientGstin: string, clientName: string, clientSku: string, description: string,
): Promise<{ mapping: any; isNew: boolean }> {
  const existing = await lookupMapping(orgId, clientGstin, clientSku)
  if (existing && existing.get('status') === 'confirmed') {
    // A confirmed repack SKU with no material key (grainVariety) means the fill-time bulk-stock gate
    // is disabled (availability.ts skips it when grainVariety is blank). Surface it so a manager
    // sets the variety in Finished Goods Config.
    if (existing.get('productionMode') === 'repack' && !existing.get('grainVariety')) {
      const openFlag = await SystemFlag.findOne({ orgId, type: 'needs_material_key', status: 'open', 'payload.clientSku': clientSku })
      if (!openFlag) {
        await emitFlag({
          orgId, type: 'needs_material_key', source: 'sku_determination', severity: 'warning',
          audience: ['plant_manager', 'ops_manager', 'inventory_manager'],
          message: `Repack SKU ${clientSku} has no material key — bulk-stock check is disabled until you set its grain/material variety in Finished Goods Config.`,
          payload: { clientSku },
        })
      }
    }
    return { mapping: existing, isNew: false }
  }

  // A known SKU from a NEW GSTIN of the same company is the same product: copy the confirmed sibling
  // (catalog code included) instead of an AI guess that lands as pending and floods new_sku flags.
  // Price differences between the two GSTINs are still caught by the PO's price-discrepancy check.
  const sib = await siblingMapping(orgId, clientGstin, clientSku)
  if (sib) {
    const copied = Object.fromEntries(SIBLING_FIELDS.filter(k => sib[k] !== undefined).map(k => [k, sib[k]]))
    const mapping = await ClientSkuMapping.findOneAndUpdate(
      { orgId, clientGstin, clientSku },
      { $set: { clientName, ...copied, status: 'confirmed', confirmedBy: 'sibling-copy', confirmedAt: new Date() } },
      { upsert: true, new: true },
    )
    await resolveNewSkuFlags(orgId, clientGstin, clientSku, 'sibling-copy')
    return { mapping, isNew: false }
  }

  const proposed = await proposeMapping(description)
  const mapping = await ClientSkuMapping.findOneAndUpdate(
    { orgId, clientGstin, clientSku },
    { $set: { clientName, ...proposed, status: 'pending' } },
    { upsert: true, new: true },
  )
  // One open flag per (GSTIN, SKU): a still-pending SKU appears on many POs, and flagging each sighting
  // turned 89 unconfirmed SKUs into 351 flags in one day.
  const openSkuFlag = await SystemFlag.findOne({ orgId, type: 'new_sku', status: 'open', 'payload.clientGstin': clientGstin, 'payload.clientSku': clientSku })
  if (!openSkuFlag) await emitFlag({
    orgId, type: 'new_sku', severity: 'warning', source: 'po_ingestion',
    audience: ['ops_manager', 'plant_manager'],
    message: `New SKU needs confirmation: ${clientName} ${clientSku} → ${proposed.productLabel}`,
    payload: { clientGstin, clientSku },
  })
  // Emit needs_bom flag if no BOM exists yet and no open flag already present.
  const [openBomFlag, existingBom] = await Promise.all([
    SystemFlag.findOne({ orgId, type: 'needs_bom', status: 'open', 'payload.clientSku': clientSku }),
    MaterialBom.findOne({ orgId, productSku: clientSku }),
  ])
  if (!openBomFlag && !existingBom) {
    await emitFlag({
      orgId, type: 'needs_bom', severity: 'warning', source: 'packing_materials',
      audience: ['inventory_manager', 'plant_manager'],
      message: `Enter packing BOM for new SKU ${clientName} ${clientSku}`,
      payload: { clientSku, clientGstin },
    })
  }
  if (await needsProductConfig(orgId, proposed.grainVariety, proposed.productionMode)) {
    await emitFlag({
      orgId, type: 'needs_product_config', severity: 'warning', source: 'po_ingestion',
      audience: ['quality_manager', 'plant_manager'],
      message: `New variety needs product config (PSD): ${proposed.grainVariety}`,
      payload: { grainVariety: proposed.grainVariety },
    })
  }
  // A new repack SKU with no material key (grainVariety) means the fill-time bulk-stock gate is
  // disabled (availability.ts skips it when grainVariety is blank). Surface it so a manager sets
  // the variety in Finished Goods Config.
  if (mapping.get('productionMode') === 'repack' && !mapping.get('grainVariety')) {
    const openFlag = await SystemFlag.findOne({ orgId, type: 'needs_material_key', status: 'open', 'payload.clientSku': clientSku })
    if (!openFlag) {
      await emitFlag({
        orgId, type: 'needs_material_key', source: 'sku_determination', severity: 'warning',
        audience: ['plant_manager', 'ops_manager', 'inventory_manager'],
        message: `Repack SKU ${clientSku} has no material key — bulk-stock check is disabled until you set its grain/material variety in Finished Goods Config.`,
        payload: { clientSku },
      })
    }
  }
  return { mapping, isNew: true }
}

// Auto-create a stub ProductConfig for a newly-confirmed in-house variety so jobs schedule and the
// variety shows in the catalog. Marked needsReview until an admin saves the real kg/drum. Idempotent;
// returns the created doc, or null when nothing was created (wrong mode / null variety / already exists).
export async function ensureProductConfig(
  orgId: string, grainVariety: string | null, mode: ProductionMode, byUid: string,
): Promise<any | null> {
  if (!(await needsProductConfig(orgId, grainVariety, mode))) return null
  if (!grainVariety) return null   // guaranteed by needsProductConfig, narrows the type
  try {
    const cfg = await ProductConfig.create({
      orgId, productKey: grainVariety,
      needsReview: true, updatedBy: byUid,
    })
    await ConfigAuditLog.create({
      orgId, scope: 'product_config', key: grainVariety, param: 'created',
      oldValue: null, newValue: grainVariety, changedBy: byUid,
    })
    return cfg
  } catch (e: any) {
    if (e?.code === 11000) return null   // unique (orgId, productKey) race — another path created it
    throw e
  }
}
