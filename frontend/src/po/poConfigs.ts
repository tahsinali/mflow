import { apiGet } from '../api/client'
import { getRawStock } from '../rawmaterials/api'
import type { PoItem, PoWorkbenchConfig } from './PoWorkbench'
import type { Role } from '../auth/AuthContext'

// Single source of truth for the five material-type PO configs, centralised here so the consolidated
// Raise/Approve PO page can swap between them from one selector. Each config is exactly what the old
// per-type wrapper pages passed to <PoWorkbench>; the only additions are the per-kind label/blurb and
// the raise-role gate (mirroring the backend PO_RAISE_ROLES on each route) used to hide types a given
// user can't raise.

export type PoKind = 'raw' | 'intermediate' | 'packing' | 'whitelabel' | 'consumable'

export const PO_KIND_ORDER: PoKind[] = ['raw', 'intermediate', 'packing', 'whitelabel', 'consumable']

export interface PoKindMeta {
  kind: PoKind
  label: string          // selector chip label
  blurb: string          // one-line description under the chip
  raiseRoles: Role[]     // who may raise this kind (matches the backend route gate)
}

// Raise gates per backend route: raw/intermediate/packing/whitelabel = plant+inventory+supervisor;
// consumables additionally allows ops_manager (consumables.ts ACCESS_ROLES).
const RAISE: Role[] = ['plant_manager', 'inventory_manager', 'supervisor', 'quality_manager']
const RAISE_CONSUMABLE: Role[] = ['plant_manager', 'ops_manager', 'inventory_manager', 'supervisor', 'quality_manager']

export const PO_KIND_META: Record<PoKind, PoKindMeta> = {
  raw:          { kind: 'raw',          label: 'Raw Materials',      blurb: 'Grain — lands quarantined on receipt', raiseRoles: RAISE },
  intermediate: { kind: 'intermediate', label: 'Intermediate Goods', blurb: 'Non-grain bulk, ordered in kg',        raiseRoles: RAISE },
  packing:      { kind: 'packing',      label: 'Packing Materials',  blurb: 'Bags, cartons, labels',                raiseRoles: RAISE },
  whitelabel:   { kind: 'whitelabel',   label: 'White-Label FG',     blurb: 'Outsourced finished goods',            raiseRoles: RAISE },
  consumable:   { kind: 'consumable',   label: 'Consumables',        blurb: 'Tape, gloves, oil and the like',       raiseRoles: RAISE_CONSUMABLE },
}

// ---- per-kind line-item loaders (lifted verbatim from the retired wrapper pages) ----
const loadRaw = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: Array<{ _id: string; name: string; unit?: string; onHand?: number; status?: PoItem['status']; parLevel?: number; preferredVendorId?: string | null }> }>('/raw-materials?category=grain')
  return (r.items ?? []).map(m => ({
    id: m._id, name: m.name, unit: m.unit, onHand: m.onHand, status: m.status,
    parLevel: m.parLevel, preferredVendorId: m.preferredVendorId ? String(m.preferredVendorId) : undefined,
  }))
}

const loadIntermediate = async (): Promise<PoItem[]> => {
  const r = await getRawStock('exclude=grain')
  return (r.items ?? []).map(m => ({
    id: m._id, name: m.name, unit: m.unit, onHand: m.onHand, status: m.status,
    parLevel: m.parLevel,
    preferredVendorId: (m as { preferredVendorId?: string | null }).preferredVendorId
      ? String((m as { preferredVendorId?: string | null }).preferredVendorId) : undefined,
  }))
}

const loadPacking = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: Array<{ _id: string; name: string; category?: string; unit?: string; onHand?: number; status?: PoItem['status']; parLevel?: number; preferredVendorId?: string | null }> }>('/materials')
  // Show the material TYPE alongside the name so variants are distinguishable
  // (e.g. "Sharbati 1kg front label" vs "Sharbati 1kg blank pouch").
  return (r.items ?? []).map(m => ({
    id: m._id,
    name: m.category ? `${m.name} ${m.category.replace(/_/g, ' ')}` : m.name,
    unit: m.unit, onHand: m.onHand, status: m.status, parLevel: m.parLevel,
    preferredVendorId: m.preferredVendorId ? String(m.preferredVendorId) : undefined,
  }))
}

const loadWhiteLabel = async (): Promise<PoItem[]> => {
  const skus = await apiGet<Array<{ _id: string; clientSku: string; productLabel: string }>>('/sku-catalog/outsourced')
  return (skus ?? []).map(s => ({ id: s._id, name: `${s.productLabel} (${s.clientSku})` }))
}

const loadConsumable = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: Array<{ _id: string; name: string; unit?: string; onHand?: number; status?: PoItem['status']; parLevel?: number; preferredVendorId?: string | null; unitCost?: number; gstRate?: number }> }>('/consumables')
  return (r.items ?? []).map(m => ({
    id: m._id, name: m.name, unit: m.unit, onHand: m.onHand, status: m.status,
    parLevel: m.parLevel, preferredVendorId: m.preferredVendorId ? String(m.preferredVendorId) : undefined,
    // Pre-fill the PO line's price + GST from config (editable per line).
    defaultCost: m.unitCost, defaultGst: m.gstRate,
  }))
}

// Each config is the workbench setup for one kind. Contextual `links` (→ stock, ingest invoice) are
// kept so nothing that lived on the old per-type pages is lost.
export const PO_CONFIGS: Record<PoKind, PoWorkbenchConfig> = {
  raw: {
    title: 'Raw Material Purchase Orders',
    apiBase: '/raw-materials/po',
    itemNoun: 'material', qtyLabel: 'Qty', loadItems: loadRaw, richStock: true,
    links: [
      { href: '/raw-materials/config', label: '→ Raw Materials stock' },
      { href: '/raw-materials/invoices', label: '+ Ingest Invoice PDF', primary: true },
    ],
    receiveMode: 'qty',
    receiveHint: 'Received stock lands quarantined (no on-hand) until the quality manager clears it on the Incoming Inspection queue. The PO still advances.',
  },
  intermediate: {
    title: 'Intermediate Goods Purchase Orders',
    apiBase: '/intermediate-materials/po',
    itemNoun: 'material', qtyLabel: 'kg', loadItems: loadIntermediate, richStock: true,
    links: [{ href: '/intermediate-materials/config', label: '→ Intermediate Goods stock' }],
    receiveMode: 'qty',
  },
  packing: {
    title: 'Packing Material Purchase Orders',
    apiBase: '/materials/po',
    itemNoun: 'material', qtyLabel: 'Qty', loadItems: loadPacking, richStock: true,
    links: [
      { href: '/materials/config', label: '→ Packing Materials stock' },
      { href: '/materials/invoices', label: '+ Ingest Invoice PDF', primary: true },
    ],
    receiveMode: 'qty',
  },
  whitelabel: {
    title: 'White-Label Purchase Orders',
    apiBase: '/white-label/po',
    itemNoun: 'SKU', qtyLabel: 'Units', loadItems: loadWhiteLabel,
    links: [{ href: '/finished-goods', label: '→ Finished Goods Stock' }],
    receiveMode: 'whitelabel',
    receiveHint: 'Books the goods into finished-goods stock against this PO (batch code required).',
  },
  consumable: {
    title: 'Consumables Purchase Orders',
    apiBase: '/consumables/po',
    itemNoun: 'consumable', qtyLabel: 'Qty', loadItems: loadConsumable, richStock: true,
    links: [{ href: '/consumables', label: '→ Consumables Stock' }],
    receiveMode: 'qty',
    receiveHint: 'Records goods received against this PO and adds them to consumables stock.',
  },
}
