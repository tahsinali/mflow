import CartonConfig from '../models/CartonConfig'

// Packs-per-carton for a pack size, or null if not configured.
export async function packsPerCarton(orgId: string, packSizeGrams?: number | null): Promise<number | null> {
  if (!packSizeGrams || packSizeGrams <= 0) return null
  const cfg = await CartonConfig.findOne({ orgId, packSizeGrams }).lean()
  return cfg ? Number((cfg as any).packsPerCarton) : null
}

// SOFT reconciliation (W4d): the packer enters sealed pouches + cartons; we don't force the math, we
// just check whether they reconcile. A partial last carton is fine, so cartons should land between
// floor and ceil of (sealed / perCarton). 'unknown' when the pack size has no carton config.
// The card WARNS on 'mismatch'; if submitted un-fixed, the completion raises an alarm.
export function reconcileCartons(sealedPouches: number, cartons: number, perCarton: number | null):
  { status: 'ok' | 'mismatch' | 'unknown'; expectedCartons: number | null } {
  if (!perCarton || perCarton <= 0) return { status: 'unknown', expectedCartons: null }
  const expected = sealedPouches / perCarton
  const ok = cartons >= Math.floor(expected) && cartons <= Math.ceil(expected)
  return { status: ok ? 'ok' : 'mismatch', expectedCartons: Math.ceil(expected) }
}
