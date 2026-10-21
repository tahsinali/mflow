// A client SKU's readable name: the product label, with its pack size added when the label does not already say it
// ('Sharbati Atta' + 1000 g → 'Sharbati Atta 1 kg'; 'Sharbati Atta 1Kg' stays as it is). Matches the planner's withPack.
export function productName(label: string | null | undefined, packSizeGrams?: number | null): string | null {
  const name = (label ?? '').trim()
  if (!name) return null
  if (!packSizeGrams || /\d\s*(g|gm|gms|kg|ml|l)\b/i.test(name)) return name
  const size = packSizeGrams >= 1000 ? `${+(packSizeGrams / 1000).toFixed(2)} kg` : `${packSizeGrams} g`
  return `${name} ${size}`
}
