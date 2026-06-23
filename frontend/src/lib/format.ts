// Display a gram weight, rolling up to kg at 1000 g and above (e.g. 5000 g → "5 kg", 1500 g →
// "1.5 kg", 500 g → "500 g"). Returns '' for nullish input so it drops cleanly out of meta lines.
export function fmtWeight(grams?: number | null): string {
  if (grams == null) return ''
  if (grams >= 1000) {
    const kg = grams / 1000
    return `${Number.isInteger(kg) ? kg : Number(kg.toFixed(2))} kg`
  }
  return `${grams} g`
}
