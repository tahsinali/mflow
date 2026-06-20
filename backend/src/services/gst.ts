// Pure GST helpers for the M6 tax invoice. State code = first 2 chars of a GSTIN.
export function stateCode(gstin?: string | null): string | null {
  if (!gstin || gstin.length < 2) return null
  return gstin.slice(0, 2)
}

// Intra-state (CGST+SGST) only when both GSTINs are present and share a state code; else inter (IGST).
export function gstMode(clientGstin?: string | null, orgGstin?: string | null): 'intra' | 'inter' {
  const a = stateCode(clientGstin), b = stateCode(orgGstin)
  return a && b && a === b ? 'intra' : 'inter'
}

const r2 = (n: number): number => Math.round(n * 100) / 100

// Split a taxable amount into CGST/SGST (intra) or IGST (inter) at the given percent rate.
export function taxSplit(taxable: number, gstRate: number, mode: 'intra' | 'inter'): { cgst: number; sgst: number; igst: number } {
  const tax = (taxable * gstRate) / 100
  return mode === 'intra'
    ? { cgst: r2(tax / 2), sgst: r2(tax / 2), igst: 0 }
    : { cgst: 0, sgst: 0, igst: r2(tax) }
}
