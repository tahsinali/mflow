import { splitCsvLine, ChannelSalesParseError, type ParsedSales, type ParsedSaleRow } from './channelSalesParse'

// Blinkit's "Sales Details Excel" report (it is a CSV despite the name) → the shared channel-sale rows.
// Shape, from the live portal on 2026-11-11:
//   item_id,item_name,manufacturer_id,manufacturer_name,city_id,city_name,category,date,qty_sold,mrp
//   10322831,Mill Story Stone Ground Kashmiri Chilli Powder 100 g,13786,Mill Story,1,Bengaluru,"Dry Fruits, Masala & Oil",2026-11-03,2.0,298.0
// One row per item per city per day. `mrp` is the day's MRP VALUE (qty × MRP — 2 × ₹149 = 298), i.e. the
// channel's retail value like FirstClub's gmv, not our revenue. Dates are ISO.

const COLS = { itemId: 'item_id', itemName: 'item_name', brand: 'manufacturer_name', city: 'city_name', category: 'category', date: 'date', qty: 'qty_sold', mrp: 'mrp' } as const
const REQUIRED: (keyof typeof COLS)[] = ['itemId', 'itemName', 'city', 'date', 'qty', 'mrp']

function isoDay(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim())
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return d.getUTCDate() === Number(m[3]) && d.getUTCMonth() === Number(m[2]) - 1 ? d : null
}

// `categories` (item_id → Blinkit category) rides beside the rows rather than in ChannelSale: the pulse only
// needs it for the weeks the same report covers, and the shared sales store stays channel-neutral.
export function parseBlinkitSalesCsv(text: string): ParsedSales & { categories: Map<string, string> } {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim() !== '')
  if (!lines.length) throw new ChannelSalesParseError('empty_file')
  const header = splitCsvLine(lines[0]).map(h => h.toLowerCase().replace(/^"|"$/g, ''))
  const idx = Object.fromEntries(Object.entries(COLS).map(([k, name]) => [k, header.indexOf(name)])) as Record<keyof typeof COLS, number>
  const missing = REQUIRED.filter(k => idx[k] < 0).map(k => COLS[k])
  if (missing.length) throw new ChannelSalesParseError(`missing_columns:${missing.join(',')}`)

  const rows: ParsedSaleRow[] = []
  const rejected: { line: number; reason: string }[] = []
  const categories = new Map<string, string>()
  for (let i = 1; i < lines.length; i++) {
    const f = splitCsvLine(lines[i])
    const get = (k: keyof typeof COLS) => idx[k] < 0 ? '' : (f[idx[k]] ?? '').replace(/^"|"$/g, '').trim()
    const saleDate = isoDay(get('date'))
    if (!saleDate) { rejected.push({ line: i + 1, reason: `bad_date:${get('date')}` }); continue }
    const channelSku = get('itemId')
    const productName = get('itemName')
    if (!channelSku || !productName) { rejected.push({ line: i + 1, reason: 'missing_identity' }); continue }
    const units = Number(get('qty'))
    const gmv = Number(get('mrp'))
    if (!Number.isFinite(units) || !Number.isFinite(gmv)) { rejected.push({ line: i + 1, reason: 'non_numeric' }); continue }
    // City upper-cased like the FirstClub feed, so 'Bengaluru' and 'BENGALURU' never split a group.
    if (get('category')) categories.set(channelSku, get('category'))
    rows.push({ saleDate, channelSku, productName, brand: get('brand'), city: get('city').toUpperCase() || 'UNKNOWN', units, gmv })
  }
  let window: ParsedSales['window'] = null
  if (rows.length) {
    const ts = rows.map(r => r.saleDate.getTime())
    window = { from: new Date(Math.min(...ts)), to: new Date(Math.max(...ts)) }
  }
  return { rows, window, rejected, cityAssumed: false, inferred: [], categories }
}
