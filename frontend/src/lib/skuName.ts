// Shared SKU-name display helper. Mill product labels are the bare product name ("Sharbati") with
// the pack size held separately in packSizeGrams, so lists that show only the label can't tell pack
// variants apart. skuName() composes "label + pack size" (e.g. "Sharbati 400g") wherever a
// SKU-level name is shown (Sales Orders, challans, dispatch). Dedup-guarded so a label that already
// contains its size isn't doubled.

// 400 -> "400g", 1000 -> "1kg", 1500 -> "1.5kg"
export function fmtPack(g?: number | null): string {
  if (!g || g <= 0) return ''
  return g % 1000 === 0 ? `${g / 1000}kg` : g > 1000 ? `${g / 1000}kg` : `${g}g`
}

export function skuName(p: {
  productLabel?: string | null
  product?: string | null
  clientSku?: string | null
  packSizeGrams?: number | null
}): string {
  const base = (p.productLabel || p.product || p.clientSku || '').trim()
  const pack = fmtPack(p.packSizeGrams)
  if (!pack) return base
  return base.toLowerCase().includes(pack.toLowerCase()) ? base : `${base} ${pack}`
}

// "Sharbati 5kg (SKU123)": the name a person reads plus the code they search by. Just the code when nothing names it.
export function skuWithCode(p: { productLabel?: string | null; clientSku: string; packSizeGrams?: number | null }): string {
  const name = p.productLabel && p.productLabel !== p.clientSku ? skuName(p) : ''
  return name ? `${name} (${p.clientSku})` : p.clientSku
}
