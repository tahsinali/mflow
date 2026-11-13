import ChannelSale from '../models/ChannelSale'
import { parseChannelSalesCsv, type ParsedSaleRow, type InferredColumn } from './channelSalesParse'

// Commits a parsed channel export. The whole dedup story is the unique key
// (orgId, channel, saleDate, channelSku, city): the channel reports at most one line per listing per
// city per day, so re-forwarding a report — or forwarding a month of OVERLAPPING reports in any
// order — converges on identical totals instead of double-counting.
//
// Deliberately NOT implemented: any sweep that zeroes rows inside the file's window that the file
// omits. Two real August reports (1–23 and 1–31) agree row-for-row on all 819 shared rows with zero
// restatements, and every row unique to the fuller file falls OUTSIDE the narrower file's window. A
// sweep would therefore protect against a pattern the channel doesn't exhibit, while actively
// destroying good data the moment an older report is forwarded after a newer one — which is exactly
// what happens when a backlog is forwarded out of order. Restatements are logged instead (below), so
// if the channel ever does revise history we find out from evidence rather than by guessing.

export interface IngestResult {
  inserted: number
  updated: number      // same key, a value actually changed (a restatement — see `restatements`)
  unchanged: number    // same key, identical values — the ordinary re-forward case
  rejected: { line: number; reason: string }[]
  window: { from: Date; to: Date } | null
  /** Same-key rows whose numbers moved. Empty in every file seen so far; logged loudly if not. */
  restatements: { saleDate: string; channelSku: string; city: string; from: [number, number]; to: [number, number] }[]
}

export async function ingestChannelSalesRows(
  orgId: string, channel: string, rows: ParsedSaleRow[], sourceLabel: string,
  rejected: { line: number; reason: string }[] = [],
  window: { from: Date; to: Date } | null = null,
): Promise<IngestResult> {
  const result: IngestResult = { inserted: 0, updated: 0, unchanged: 0, rejected, window, restatements: [] }
  if (!rows.length) return result

  // Collapse duplicates WITHIN one file before writing: a bulkWrite may not target the same document
  // twice, and a channel pivot could in principle emit a split line. Last line for a key wins.
  const byKey = new Map<string, ParsedSaleRow>()
  for (const r of rows) byKey.set(`${r.saleDate.toISOString()}|${r.channelSku}|${r.city}`, r)
  const deduped = [...byKey.values()]

  // Read the existing rows for exactly these keys so we can classify each write and spot restatements.
  const existing = await ChannelSale.find({
    orgId, channel,
    saleDate: { $in: deduped.map(r => r.saleDate) },
    channelSku: { $in: [...new Set(deduped.map(r => r.channelSku))] },
    city: { $in: [...new Set(deduped.map(r => r.city))] },
  }).select('saleDate channelSku city units gmv').lean() as any[]

  const prior = new Map(existing.map(e =>
    [`${new Date(e.saleDate).toISOString()}|${e.channelSku}|${e.city}`, e]))

  for (const [key, r] of byKey) {
    const p = prior.get(key)
    if (!p) { result.inserted++; continue }
    if (p.units === r.units && p.gmv === r.gmv) { result.unchanged++; continue }
    result.updated++
    result.restatements.push({
      saleDate: r.saleDate.toISOString().slice(0, 10), channelSku: r.channelSku, city: r.city,
      from: [p.units, p.gmv], to: [r.units, r.gmv],
    })
  }

  await ChannelSale.bulkWrite(deduped.map(r => ({
    updateOne: {
      filter: { orgId, channel, saleDate: r.saleDate, channelSku: r.channelSku, city: r.city },
      update: {
        $set: {
          units: r.units, gmv: r.gmv,
          productName: r.productName, brand: r.brand, sourceLabel,
        },
      },
      upsert: true,
    },
  })), { ordered: false })

  if (result.restatements.length) {
    console.warn(`[channel-sales] ${channel}/${orgId}: ${result.restatements.length} restated row(s) from "${sourceLabel}"`,
      result.restatements.slice(0, 10))
  }
  return result
}

// Convenience: parse + commit one CSV payload.
export async function ingestChannelSalesCsv(
  orgId: string, channel: string, csv: string, sourceLabel: string, defaultCity?: string,
): Promise<IngestResult & { cityAssumed: boolean; inferred: InferredColumn[] }> {
  const parsed = parseChannelSalesCsv(csv, { defaultCity })
  const r = await ingestChannelSalesRows(orgId, channel, parsed.rows, sourceLabel, parsed.rejected, parsed.window)
  if (parsed.inferred.length) {
    console.warn(`[channel-sales] ${orgId}/${channel} ${sourceLabel}: columns read by content — ${parsed.inferred.map(c => `${c.header}→${c.field}`).join(', ')}`)
  }
  return { ...r, cityAssumed: parsed.cityAssumed, inferred: parsed.inferred }
}
