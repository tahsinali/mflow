import { withPack } from './ui'

// Packing list (2026-11-24): the POs ticked on the aggregator as one sheet for the packers — a row per SKU, a column
// per PO, each cell that PO's order as it stands: what is already invoiced plus what is still to ship (2026-12-02 —
// invoices are often raised before the packing, so a fully invoiced PO still needs packing). A SKU at two MRPs (the same product for two clients) is two rows,
// since the packer stickers each MRP separately.
export interface PackLine { clientSku: string; ourSku: string | null; name: string; packSizeGrams: number | null; remaining: number; shipped?: number; mrp: number | null }
export interface PackPo { poNumber: string; brand: string; due: string; lines: PackLine[] }
// owedOnly (Shobhit 2026-12-10): count only what is still to ship. A selection across days and clients picks up POs
// already invoiced and packed, and invoiced + to ship would have them packed twice.
const qtyOf = (l: PackLine, owedOnly: boolean) => (owedOnly ? 0 : l.shipped ?? 0) + l.remaining
export interface PackRow { key: string; name: string; mrp: number | null; grams: number | null; qty: number[]; total: number }
// kg: each PO's weight to pack, from the pack sizes; unsized: packs whose SKU has no pack size, so no weight.
export interface PackSheet { pos: PackPo[]; rows: PackRow[]; totals: number[]; total: number; kg: number[]; totalKg: number; unsized: number[]; totalUnsized: number; emptyPos: string[] }

export function packSheet(pos: PackPo[], owedOnly = false): PackSheet {
  const rows = new Map<string, PackRow>()
  pos.forEach((po, i) => {
    for (const l of po.lines) {
      const qty = qtyOf(l, owedOnly)
      if (qty <= 0) continue
      const key = `${l.ourSku ?? l.clientSku}|${l.mrp ?? ''}`
      const r = rows.get(key) ?? { key, name: withPack(l.name, l.packSizeGrams), mrp: l.mrp, grams: l.packSizeGrams, qty: pos.map(() => 0), total: 0 }
      r.qty[i] += qty
      r.total += qty
      rows.set(key, r)
    }
  })
  // Biggest total first, so the packer starts on the bulk lines (Shobhit 2026-12-08); name then MRP break ties.
  const list = [...rows.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name) || (a.mrp ?? 0) - (b.mrp ?? 0))
  // A PO with nothing to pack gets no column; it is named under the sheet instead.
  const all = pos.map((_, i) => list.reduce((a, r) => a + r.qty[i], 0))
  const keep = pos.map((_, i) => all[i] > 0)
  for (const r of list) r.qty = r.qty.filter((_, i) => keep[i])
  const totals = all.filter((_, i) => keep[i])
  const kg = totals.map((_, i) => Math.round(list.reduce((a, r) => a + (r.grams ? r.qty[i] * r.grams : 0), 0) / 100) / 10)
  const unsized = totals.map((_, i) => list.reduce((a, r) => a + (r.grams ? 0 : r.qty[i]), 0))
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
  return { pos: pos.filter((_, i) => keep[i]), rows: list, totals, total: sum(totals), kg, totalKg: Math.round(sum(kg) * 10) / 10, unsized, totalUnsized: sum(unsized), emptyPos: pos.filter((_, i) => !keep[i]).map(p => p.poNumber) }
}

// Many POs (Shobhit 2026-12-10): no column per PO — a row per SKU, client and MRP, the SKU's rows together with its
// total, biggest SKU first and its biggest client first. The client is named on the row so each MRP sticker goes on
// the right client's packs.
export interface PackListRow { client: string; mrp: number | null; qty: number }
export interface PackListGroup { key: string; name: string; grams: number | null; total: number; rows: PackListRow[] }
export interface PackList { groups: PackListGroup[]; total: number; totalKg: number; totalUnsized: number; clients: number; emptyPos: string[] }

export function packList(pos: PackPo[], owedOnly = false): PackList {
  const groups = new Map<string, PackListGroup>()
  const packs = new Map<string, number>()   // poNumber → units on the sheet
  for (const po of pos) {
    for (const l of po.lines) {
      const qty = qtyOf(l, owedOnly)
      if (qty <= 0) continue
      const key = l.ourSku ?? `${po.brand}|${l.clientSku}`
      const g = groups.get(key) ?? { key, name: withPack(l.name, l.packSizeGrams), grams: l.packSizeGrams, total: 0, rows: [] }
      const r = g.rows.find(x => x.client === po.brand && x.mrp === (l.mrp ?? null)) ?? (g.rows[g.rows.push({ client: po.brand, mrp: l.mrp ?? null, qty: 0 }) - 1])
      r.qty += qty
      g.total += qty
      groups.set(key, g)
      packs.set(po.poNumber, (packs.get(po.poNumber) ?? 0) + qty)
    }
  }
  const list = [...groups.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
  for (const g of list) g.rows.sort((a, b) => b.qty - a.qty || a.client.localeCompare(b.client) || (a.mrp ?? 0) - (b.mrp ?? 0))
  const total = list.reduce((a, g) => a + g.total, 0)
  const totalKg = Math.round(list.reduce((a, g) => a + (g.grams ? g.total * g.grams : 0), 0) / 100) / 10
  const totalUnsized = list.reduce((a, g) => a + (g.grams ? 0 : g.total), 0)
  const clients = new Set(list.flatMap(g => g.rows.map(r => r.client))).size
  return { groups: list, total, totalKg, totalUnsized, clients, emptyPos: pos.filter(p => !packs.get(p.poNumber)).map(p => p.poNumber) }
}
