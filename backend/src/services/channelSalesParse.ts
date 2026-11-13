// Pure CSV → rows for a channel sell-through export. No IO, no DB — unit-tested directly.
//
// FirstClub's shape (verified against two real August files):
//   sale_date,FCN,product_name,Brand,City,Sum of units_sold,Sum of gmv
//   01-08-2026,"FC250429004627","Mill Story ... 1kg","Mill Story","BLR","25","3725"
// Dates are DD-MM-YYYY. Every field is quoted, including the numerics.

export interface ParsedSaleRow {
  saleDate: Date
  channelSku: string
  productName: string
  brand: string
  city: string
  units: number
  gmv: number
}

export interface ParsedSales {
  rows: ParsedSaleRow[]
  /** True when the file had no City column at all and every row was attributed to `defaultCity`. */
  cityAssumed: boolean
  /** Inclusive coverage window actually present in the file, or null when it has no usable rows. */
  window: { from: Date; to: Date } | null
  /** Rows dropped, with the 1-based file line and why. Surfaced to the operator — never swallowed. */
  rejected: { line: number; reason: string }[]
}

// Minimal RFC4180-ish splitter: handles quoted fields and doubled "" escapes. The export has commas
// inside quoted product names, so a naive split(',') corrupts rows.
export function splitCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++ } else inQ = false
      } else cur += c
    } else if (c === '"') inQ = true
    else if (c === ',') { out.push(cur); cur = '' }
    else cur += c
  }
  out.push(cur)
  return out.map(s => s.trim())
}

// DD-MM-YYYY → UTC midnight. Anchoring to UTC keeps a sale day stable regardless of server timezone;
// these are calendar days from the channel, not instants.
export function parseDdMmYyyy(s: string): Date | null {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s.trim())
  if (!m) return null
  const [, dd, mm, yyyy] = m
  const d = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)))
  // Reject impossible dates that Date would silently roll over (32-01 → 01-02).
  if (d.getUTCDate() !== Number(dd) || d.getUTCMonth() !== Number(mm) - 1) return null
  return d
}

// Header aliases → our field. Tolerant of case and of the channel renaming its aggregate columns
// ("Sum of units_sold" is a pivot-table artifact and is exactly the sort of thing that gets edited).
const HEADER_MAP: Record<string, keyof ParsedSaleRow> = {
  'sale_date': 'saleDate', 'date': 'saleDate',
  // FirstClub renamed FCN → product_id from the 11 Nov 2026 report (same FC… listing ids).
  'fcn': 'channelSku', 'product_id': 'channelSku', 'sku': 'channelSku', 'listing_id': 'channelSku',
  'product_name': 'productName', 'product': 'productName',
  'brand': 'brand',
  'city': 'city',
  'sum of units_sold': 'units', 'units_sold': 'units', 'units': 'units',
  // FirstClub renamed the GMV column to total_gmv from the 28 Sep 2026 report. Same measure — per-unit
  // prices match the old column product for product.
  'sum of gmv': 'gmv', 'gmv': 'gmv', 'sum of total_gmv': 'gmv', 'total_gmv': 'gmv',
}

export class ChannelSalesParseError extends Error {}

// FirstClub's earliest reports predate Hyderabad opening, so they carry no City column at all.
// Those files are still perfectly good data — they are simply single-market — so rather than
// rejecting them we attribute the rows to the only market that existed then. This is a real
// assumption about the world, so it is a named option with a default, not a silent fallback, and the
// result says `cityAssumed` so a caller can surface it.
export const DEFAULT_CITY = 'BLR'

export function parseChannelSalesCsv(text: string, opts: { defaultCity?: string } = {}): ParsedSales {
  // Tolerate a UTF-8 BOM (Excel adds one) and either line ending.
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim() !== '')
  if (!lines.length) throw new ChannelSalesParseError('empty_file')

  const header = splitCsvLine(lines[0]).map(h => h.toLowerCase().replace(/^"|"$/g, ''))
  const col: Partial<Record<keyof ParsedSaleRow, number>> = {}
  header.forEach((h, i) => { const f = HEADER_MAP[h]; if (f && col[f] === undefined) col[f] = i })

  // Brand is optional. City is optional TOO, but only in the whole-column sense: a file from before
  // the second market opened has no City column, and every row belongs to the one market that
  // existed. Everything else identifies or measures the row and cannot be inferred.
  const required: (keyof ParsedSaleRow)[] = ['saleDate', 'channelSku', 'productName', 'units', 'gmv']
  const missing = required.filter(f => col[f] === undefined)
  if (missing.length) throw new ChannelSalesParseError(`missing_columns:${missing.join(',')}`)

  const defaultCity = (opts.defaultCity || DEFAULT_CITY).toUpperCase()
  const cityAssumed = col.city === undefined
  const rows: ParsedSaleRow[] = []
  const rejected: { line: number; reason: string }[] = []

  for (let i = 1; i < lines.length; i++) {
    const f = splitCsvLine(lines[i])
    const get = (k: keyof ParsedSaleRow) => (f[col[k] as number] ?? '').replace(/^"|"$/g, '').trim()

    const saleDate = parseDdMmYyyy(get('saleDate'))
    if (!saleDate) { rejected.push({ line: i + 1, reason: `bad_date:${get('saleDate')}` }); continue }

    const channelSku = get('channelSku')
    const productName = get('productName')
    if (!channelSku || !productName) { rejected.push({ line: i + 1, reason: 'missing_identity' }); continue }

    const units = Number(get('units'))
    const gmv = Number(get('gmv'))
    if (!Number.isFinite(units) || !Number.isFinite(gmv)) {
      rejected.push({ line: i + 1, reason: 'non_numeric' }); continue
    }

    rows.push({
      saleDate, channelSku, productName,
      brand: get('brand'),
      // City is the channel's market code; upper-case so 'blr' and 'BLR' never split a group. A file
      // with no City column (or a blank cell in one) falls back to the single-market default.
      city: (cityAssumed ? '' : get('city')).toUpperCase() || defaultCity,
      units, gmv,
    })
  }

  let window: { from: Date; to: Date } | null = null
  if (rows.length) {
    const ts = rows.map(r => r.saleDate.getTime())
    window = { from: new Date(Math.min(...ts)), to: new Date(Math.max(...ts)) }
  }
  return { rows, window, rejected, cityAssumed }
}
