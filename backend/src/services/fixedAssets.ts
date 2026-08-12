import { istMonth } from './recurringExpenses'
import type { DepreciableAsset } from './depreciation'

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : null
}

export interface CleanAssetInput { name: string; cost: number; salvageValue: number; usefulLifeYears: number; purchaseDate: Date; notes: string }

// Validate + coerce a create body. Returns null on any invalid required field.
export function sanitizeAssetInput(body: any): CleanAssetInput | null {
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  const cost = num(body?.cost)
  const usefulLifeYears = num(body?.usefulLifeYears)
  const salvageValue = body?.salvageValue == null || body.salvageValue === '' ? 0 : num(body.salvageValue)
  const purchaseDate = body?.purchaseDate ? new Date(body.purchaseDate) : null
  const notes = typeof body?.notes === 'string' ? body.notes.trim() : ''
  if (!name) return null
  if (cost == null || cost < 0) return null
  if (usefulLifeYears == null || usefulLifeYears <= 0) return null
  if (salvageValue == null || salvageValue < 0) return null
  if (!purchaseDate || isNaN(purchaseDate.getTime())) return null
  return { name, cost, salvageValue, usefulLifeYears, purchaseDate, notes }
}

export function assetToDepreciable(doc: { cost: number; salvageValue: number; usefulLifeYears: number; purchaseDate: Date; disposedDate?: Date | null }): DepreciableAsset {
  return {
    cost: doc.cost, salvageValue: doc.salvageValue ?? 0, usefulLifeYears: doc.usefulLifeYears,
    purchaseMonth: istMonth(new Date(doc.purchaseDate)),
    disposedMonth: doc.disposedDate ? istMonth(new Date(doc.disposedDate)) : null,
  }
}
