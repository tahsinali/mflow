// Kg of intermediate flour a sub-lot represents. Sievers now enter kg directly (stored as `kg`);
// legacy lots stored a drum count, so fall back to drumCount × kgPerDrum(variety) when kg is absent.
export function subLotKg(kg: unknown, drumCount: unknown, kgPerDrum: number): number {
  const k = Number(kg)
  if (Number.isFinite(k) && k > 0) return k
  return (Number(drumCount) || 0) * (Number(kgPerDrum) || 0)
}
