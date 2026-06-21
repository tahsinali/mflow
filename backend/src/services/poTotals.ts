import { gstMode, taxSplit } from './gst'
import { amountInWords } from './amountInWords'

export interface PoTotalLineInput { name: string; sku?: string; hsn?: string; coo?: string; qty: number; unitCost?: number; gstRate?: number }
export interface PoTotalLine { name: string; sku?: string; hsn?: string; coo?: string; qty: number; unitCost: number; taxable: number; cgst: number; sgst: number; igst: number; total: number }
export interface PoTotals { lines: PoTotalLine[]; grandTotal: number; amountWords: string; mode: 'intra' | 'inter' }

const r2 = (n: number): number => Math.round(n * 100) / 100

// Derive priced PO lines + grand total from the raw-material price catalogue. Buyer = us (orgGstin),
// supplier = vendor (vendorGstin) → intra (CGST+SGST) vs inter (IGST).
export function computePoTotals(lines: PoTotalLineInput[], orgGstin?: string | null, vendorGstin?: string | null): PoTotals {
  const mode = gstMode(vendorGstin, orgGstin)
  const out: PoTotalLine[] = lines.map(l => {
    const unitCost = Number(l.unitCost) || 0
    const taxable = r2((Number(l.qty) || 0) * unitCost)
    const { cgst, sgst, igst } = taxSplit(taxable, Number(l.gstRate) || 0, mode)
    return { name: l.name, sku: l.sku, hsn: l.hsn, coo: l.coo, qty: l.qty, unitCost,
      taxable, cgst, sgst, igst, total: r2(taxable + cgst + sgst + igst) }
  })
  const grandTotal = r2(out.reduce((s, l) => s + l.total, 0))
  return { lines: out, grandTotal, amountWords: amountInWords(grandTotal), mode }
}
