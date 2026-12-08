import { withPack } from './ui'

// Packing list (2026-11-24): the POs ticked on the aggregator as one sheet for the packers — a row per SKU, a column
// per PO, each cell that PO's order as it stands: what is already invoiced plus what is still to ship (2026-12-02 —
// invoices are often raised before the packing, so a fully invoiced PO still needs packing). A SKU at two MRPs (the same product for two clients) is two rows,
// since the packer stickers each MRP separately.
export interface PackLine { clientSku: string; ourSku: string | null; name: string; packSizeGrams: number | null; remaining: number; shipped?: number; mrp: number | null }
export interface PackPo { poNumber: string; brand: string; due: string; lines: PackLine[] }
export interface PackRow { key: string; name: string; mrp: number | null; grams: number | null; qty: number[]; total: number }
// kg: each PO's weight to pack, from the pack sizes; unsized: packs whose SKU has no pack size, so no weight.
export interface PackSheet { pos: PackPo[]; rows: PackRow[]; totals: number[]; total: number; kg: number[]; totalKg: number; unsized: number[]; totalUnsized: number; emptyPos: string[] }

export function packSheet(pos: PackPo[]): PackSheet {
  const rows = new Map<string, PackRow>()
  pos.forEach((po, i) => {
    for (const l of po.lines) {
      const qty = (l.shipped ?? 0) + l.remaining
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
