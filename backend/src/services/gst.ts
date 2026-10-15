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

// GST state codes → names, for the schedule's Place of Supply column ("29-Karnataka", the GSTR-1 form).
export const GST_STATES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
}
// The state a GSTIN is registered in, from its first two digits ("29…" → "Karnataka"). null when unrecognised.
export const gstStateName = (gstin: string | null | undefined): string | null =>
  GST_STATES[String(gstin ?? '').slice(0, 2)] ?? null
