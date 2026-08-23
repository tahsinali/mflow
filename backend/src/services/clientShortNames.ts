import ClientTerms from '../models/ClientTerms'

// clientGstin -> operator-set short display label (Client Setup), for dense lists/tables/dropdowns.
// Only returns entries that actually have one set — callers fall back to the full clientName/GSTIN.
export async function shortNameMap(orgId: string): Promise<Map<string, string>> {
  const terms = await ClientTerms.find({ orgId, shortName: { $nin: [null, ''] } }).select('clientGstin shortName').lean()
  return new Map(terms.map(t => [t.clientGstin as string, t.shortName as string]))
}
