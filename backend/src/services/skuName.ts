// The name a SKU goes by on the dispatch screen and the tax invoice: the product plus its pack size —
// "Sharbati Atta 1Kg", "Khapli Atta 400g". The bare product label is shared by every pack size of a
// product, so a PO carrying the 400g and the 1kg of Khapli Atta printed two identical lines.
// Idempotent: a label that already carries a size ("Sharbati Atta 5Kg") is left as it is.
const HAS_SIZE = /\b\d+(\.\d+)?\s*(g|gm|gms|gram|grams|kg|kgs)\b/i

export function packSizeText(grams: number | null | undefined): string | null {
  const g = Number(grams)
  if (!Number.isFinite(g) || g <= 0) return null
  return g >= 1000 ? `${+(g / 1000).toFixed(2)}Kg` : `${g}g`
}

export function skuName(label: string | null | undefined, grams: number | null | undefined): string | null {
  if (!label) return label ?? null
  const size = packSizeText(grams)
  if (!size || HAS_SIZE.test(label)) return label
  return `${label} ${size}`
}
