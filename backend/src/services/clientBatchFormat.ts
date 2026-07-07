import ClientBatchFormat from '../models/ClientBatchFormat'

export type BatchFormatKind = 'millstory' | 'noice'

// Resolve a client's batch-code format. Unmapped clients default to 'millstory' (own brand).
export async function formatForClient(orgId: string, clientGstin?: string | null): Promise<BatchFormatKind> {
  if (!clientGstin) return 'millstory'
  const row = await ClientBatchFormat.findOne({ orgId, clientGstin }).select('format').lean()
  return ((row?.format as BatchFormatKind) ?? 'millstory')
}
