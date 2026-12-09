import Organization from '../models/Organization'
import ChannelSale from '../models/ChannelSale'
import BlinkitStock from '../models/BlinkitStock'
import BlinkitSession from '../models/BlinkitSession'
import { ensureSession, downloadSalesCsv, fetchStockOnHand, BlinkitPortalError } from './blinkitPortal'
import { parseBlinkitSalesCsv } from './blinkitSalesParse'
import { ChannelSalesParseError } from './channelSalesParse'
import { ingestChannelSalesRows } from './channelSalesIngest'
import { SecretBoxError } from './secretBox'
import { sendResendEmail, dedupeEmails, esc } from './email'

// The daily Blinkit sales pulse. Cloud Scheduler calls POST /api/blinkit-pulse/run each morning; for each
// enabled org this logs in to Blinkit's partner portal (services/blinkitPortal.ts), downloads the sales
// CSV for the last 35 days and the stock on hand, files both, and emails a short read-out: the week's
// total against the week before and what sells (plus stock, when stockAlerts is on). Nothing here needs the owner's Mac or a browser.
//
// Sales land in the shared ChannelSale store as channel 'blinkit' — the same dedup key as FirstClub, so
// the overlapping 35-day window every day upserts onto the same rows and a missed day backfills itself.
// `gmv` is Blinkit's MRP value, not our revenue; the email says "MRP value" for that reason.

export const CHANNEL = 'blinkit'
export const LOOKBACK_DAYS = 35
const DAY = 24 * 60 * 60 * 1000
const IST_MS = 5.5 * 60 * 60 * 1000
const LOCK_STALE_MS = 10 * 60 * 1000

export const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10)
const utcDay = (s: string) => new Date(`${s}T00:00:00.000Z`)
const ymd = (d: Date) => d.toISOString().slice(0, 10)

// ── Facts (pure) ─────────────────────────────────────────────────────────────────────────────────────

export interface PulseSale { saleDate: Date; channelSku: string; productName: string; city: string; units: number; gmv: number }
export interface PulseStock { facilityName: string; itemId: string; itemName: string; backendQty: number; frontendQty: number }

export interface PulseFacts {
  asOf: string                          // last sale day covered (YYYY-MM-DD)
  week: { from: string; to: string; units: number; gmv: number; prevUnits: number; prevGmv: number }
  // Each of the last 7 days (oldest first) against the same weekday a week earlier — Blinkit sales run
  // in a weekly cycle (weekends differ), so a day is only comparable with its own weekday.
  days: { day: string; units: number; prevDay: string; prevUnits: number }[]
  // Blinkit's own categories, last 7 days vs the 7 before, most units first.
  categories: { name: string; units: number; prevUnits: number; gmv: number; prevGmv: number }[]
  // Each city's last day against its own average day over the 7 days before it (Shobhit 2026-12-09: Bangalore
  // and Hyderabad apart, first thing in the email). Most units first.
  regions: { city: string; units: number; gmv: number; avgUnits: number; avgGmv: number }[]
  top: { itemId: string; name: string; units: number; gmv: number; prevUnits: number }[]
  // The items that fell furthest in units, last 7 days vs the 7 before (Shobhit 2026-12-09) — an item that sold
  // nothing this week but did the week before counts. Biggest fall first.
  drops: { itemId: string; name: string; units: number; prevUnits: number; gmv: number }[]
  itemsSold: number                     // distinct items with a sale in the last 7 days
  stock: { itemId: string; name: string; city: string; sold14: number; backend: number; frontend: number; coverDays: number | null; issue: 'out' | 'shelves_empty' | 'low' }[]
  stockOk: number                       // item×city pairs selling with enough stock
  // Selling, but Blinkit's stock data has no row for the item in that city at all (17 of 35 items on
  // 2026-11-11 — oils, jar masalas, ghee). Unknown is not zero, so these are noted, never "out of stock".
  notTracked: { name: string; city: string }[]
  citiesWithoutStock: string[]          // a selling city with no Blinkit warehouse in the stock data
  stockDay: string | null
}

// Thresholds, named so the email can explain them.
export const LOW_COVER_DAYS = 7
const TOP_N = 10
const DROPS_N = 3

// Facility names put the city first or inside ("Bengaluru B5 - Feeder Warehouse", "Super Store Lucknow
// L4 - Warehouse"); a few cities go by two names.
const CITY_ALIASES: Record<string, string[]> = {
  bengaluru: ['bengaluru', 'bangalore'], gurugram: ['gurugram', 'gurgaon'], mumbai: ['mumbai', 'bombay'],
}
const facilityInCity = (facility: string, city: string) => {
  const f = facility.toLowerCase()
  const c = city.toLowerCase()
  return (CITY_ALIASES[c] ?? [c]).some(k => f.includes(k))
}

export function buildPulseFacts(input: { sales: PulseSale[]; stock: PulseStock[]; stockDay: string | null; asOf: string; categoryOf?: Map<string, string> }): PulseFacts {
  const asOfMs = utcDay(input.asOf).getTime()
  const inRange = (d: Date, fromBack: number, toBack: number) => {
    const t = new Date(d).getTime()
    return t >= asOfMs - fromBack * DAY && t <= asOfMs - toBack * DAY
  }
  type Agg = { name: string; nameAt: number; u7: number; g7: number; uPrev7: number; byCity14: Map<string, number> }
  const items = new Map<string, Agg>()
  let units = 0, gmv = 0, prevUnits = 0, prevGmv = 0
  const unitsByDay = new Map<number, number>()   // days back from asOf (0..13) → units
  const cats = new Map<string, { units: number; prevUnits: number; gmv: number; prevGmv: number }>()
  const regions = new Map<string, { units: number; gmv: number; units7: number; gmv7: number }>()
  for (const s of input.sales) {
    const t = new Date(s.saleDate).getTime()
    if (t > asOfMs) continue
    const back = Math.round((asOfMs - utcDay(ymd(new Date(t))).getTime()) / DAY)
    if (back <= 13) unitsByDay.set(back, (unitsByDay.get(back) ?? 0) + s.units)
    if (back <= 7) {
      const r = regions.get(s.city) ?? { units: 0, gmv: 0, units7: 0, gmv7: 0 }
      if (back === 0) { r.units += s.units; r.gmv += s.gmv } else { r.units7 += s.units; r.gmv7 += s.gmv }
      regions.set(s.city, r)
    }
    const a = items.get(s.channelSku) ?? { name: s.productName, nameAt: t, u7: 0, g7: 0, uPrev7: 0, byCity14: new Map() }
    if (t >= a.nameAt) { a.name = s.productName; a.nameAt = t }   // newest listing name wins
    if (inRange(s.saleDate, 6, 0)) { a.u7 += s.units; a.g7 += s.gmv; units += s.units; gmv += s.gmv }
    if (inRange(s.saleDate, 13, 7)) { a.uPrev7 += s.units; prevUnits += s.units; prevGmv += s.gmv }
    if (inRange(s.saleDate, 13, 0)) {
      const name = input.categoryOf?.get(s.channelSku) || 'Uncategorised'
      const c = cats.get(name) ?? { units: 0, prevUnits: 0, gmv: 0, prevGmv: 0 }
      if (inRange(s.saleDate, 6, 0)) { c.units += s.units; c.gmv += s.gmv } else { c.prevUnits += s.units; c.prevGmv += s.gmv }
      cats.set(name, c)
    }
    if (inRange(s.saleDate, 13, 0)) a.byCity14.set(s.city, (a.byCity14.get(s.city) ?? 0) + s.units)
    items.set(s.channelSku, a)
  }

  const top = [...items.entries()].filter(([, a]) => a.u7 > 0)
    .sort((x, y) => y[1].u7 - x[1].u7 || y[1].g7 - x[1].g7).slice(0, TOP_N)
    .map(([itemId, a]) => ({ itemId, name: a.name, units: a.u7, gmv: round(a.g7), prevUnits: a.uPrev7 }))

  const drops = [...items.entries()].filter(([, a]) => a.uPrev7 > a.u7)
    .sort((x, y) => (y[1].uPrev7 - y[1].u7) - (x[1].uPrev7 - x[1].u7) || y[1].uPrev7 - x[1].uPrev7 || x[1].name.localeCompare(y[1].name)).slice(0, DROPS_N)
    .map(([itemId, a]) => ({ itemId, name: a.name, units: a.u7, prevUnits: a.uPrev7, gmv: round(a.g7) }))

  const stock: PulseFacts['stock'] = []
  const citiesWithoutStock = new Set<string>()
  const notTracked: PulseFacts['notTracked'] = []
  let stockOk = 0
  if (input.stock.length) {
    for (const [itemId, a] of items) {
      for (const [city, sold14] of a.byCity14) {
        if (sold14 <= 0) continue
        const cityFacilities = input.stock.filter(r => facilityInCity(r.facilityName, city))
        if (!cityFacilities.length) { citiesWithoutStock.add(city); continue }
        const rows = cityFacilities.filter(r => r.itemId === itemId)
        if (!rows.length) { notTracked.push({ name: a.name, city }); continue }
        const backend = rows.reduce((s, r) => s + r.backendQty, 0)
        const frontend = rows.reduce((s, r) => s + r.frontendQty, 0)
        const total = backend + frontend
        const coverDays = round(total / (sold14 / 14), 1)
        const issue = total <= 0 ? 'out' : frontend <= 0 ? 'shelves_empty' : coverDays < LOW_COVER_DAYS ? 'low' : null
        if (!issue) { stockOk++; continue }
        stock.push({ itemId, name: a.name, city, sold14, backend, frontend, coverDays: total > 0 ? coverDays : 0, issue })
      }
    }
  }
  const rank = { out: 0, shelves_empty: 1, low: 2 }
  stock.sort((x, y) => rank[x.issue] - rank[y.issue] || y.sold14 - x.sold14)

  return {
    asOf: input.asOf,
    week: { from: ymd(new Date(asOfMs - 6 * DAY)), to: input.asOf, units, gmv: round(gmv), prevUnits, prevGmv: round(prevGmv) },
    days: [6, 5, 4, 3, 2, 1, 0].map(b => ({
      day: ymd(new Date(asOfMs - b * DAY)), units: unitsByDay.get(b) ?? 0,
      prevDay: ymd(new Date(asOfMs - (b + 7) * DAY)), prevUnits: unitsByDay.get(b + 7) ?? 0,
    })),
    categories: [...cats.entries()].map(([name, c]) => ({ name, units: c.units, prevUnits: c.prevUnits, gmv: round(c.gmv), prevGmv: round(c.prevGmv) }))
      .sort((x, y) => y.units - x.units || y.prevUnits - x.prevUnits || x.name.localeCompare(y.name)),
    regions: [...regions.entries()].map(([city, r]) => ({ city, units: r.units, gmv: round(r.gmv), avgUnits: round(r.units7 / 7, 1), avgGmv: round(r.gmv7 / 7) }))
      .sort((x, y) => y.units - x.units || y.avgUnits - x.avgUnits || x.city.localeCompare(y.city)),
    top, drops, itemsSold: [...items.values()].filter(a => a.u7 > 0).length, stock, stockOk, notTracked: notTracked.sort((x, y) => x.name.localeCompare(y.name)), citiesWithoutStock: [...citiesWithoutStock].sort(), stockDay: input.stockDay,
  }
}

function round(n: number, dp = 0) { const f = 10 ** dp; return Math.round(n * f) / f }

// ── Email ────────────────────────────────────────────────────────────────────────────────────────────

const num = (n: number) => n.toLocaleString('en-IN', { maximumFractionDigits: 1 })
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const dayLabel = (s: string) => utcDay(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const weekdayLabel = (s: string) => `${utcDay(s).toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' })} ${dayLabel(s)}`
const pct = (now: number, before: number) => before > 0 ? `${now >= before ? '+' : ''}${Math.round(((now - before) / before) * 100)}%` : (now > 0 ? 'new' : '—')
const titleCase = (s: string) => s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase())

const ISSUE_TEXT = {
  out: 'Out of stock',
  shelves_empty: 'In warehouse, none at dark stores',
  low: 'Under a week of stock',
}

// `stockAlerts` is off by default: Blinkit's Stock on Hand appears to leave out its gourmet dark stores
// (owner, 2026-11-11), so its zeros can be false alarms. Stock is still filed daily either way.
export function pulseEmail(f: PulseFacts, notes: string[] = [], opts: { stockAlerts?: boolean } = {}): { subject: string; html: string; text: string } {
  const w = f.week
  const subject = `Blinkit pulse — ${dayLabel(w.from)}–${dayLabel(w.to)}: ${num(w.units)} units (${pct(w.units, w.prevUnits)} vs week before)`
  const text: string[] = []
  const html: string[] = []
  const td = 'style="padding:4px 8px;border-bottom:1px solid #eee"'
  const tdr = 'style="padding:4px 8px;border-bottom:1px solid #eee;text-align:right"'
  const th = 'style="padding:4px 8px;text-align:left;border-bottom:2px solid #ccc;font-weight:600"'
  const table = (head: string[], rows: string[][], rightFrom = 1, total?: string[]) =>
    `<table style="border-collapse:collapse;font-size:13px;margin:4px 0 16px">`
    + `<tr>${head.map((h, i) => `<th ${i >= rightFrom ? th.replace('text-align:left', 'text-align:right') : th}>${esc(h)}</th>`).join('')}</tr>`
    + rows.map(r => `<tr>${r.map((c, i) => `<td ${i >= rightFrom ? tdr : td}>${esc(c)}</td>`).join('')}</tr>`).join('')
    + (total ? `<tr>${total.map((c, i) => `<td style="padding:6px 8px;border-top:2px solid #ccc;font-weight:600${i >= rightFrom ? ';text-align:right' : ''}">${esc(c)}</td>`).join('')}</tr>` : '')
    + `</table>`

  const headline = `Last 7 days (${dayLabel(w.from)}–${dayLabel(w.to)}): ${num(w.units)} units, ${inr(w.gmv)} MRP value — ${pct(w.units, w.prevUnits)} units and ${pct(w.gmv, w.prevGmv)} value against the 7 days before.`
  text.push(headline)
  html.push(`<p>${esc(headline)}</p>`)

  // By region first: yesterday in each city against that city's average day over the 7 days before.
  html.push(`<h3 style="margin:16px 0 4px">${esc(weekdayLabel(f.asOf))} by region</h3>`)
  text.push('', `BY REGION (${weekdayLabel(f.asOf)} vs average day of the 7 before)`)
  if (!f.regions.length) {
    html.push(`<p>No sales in the last 8 days.</p>`); text.push('No sales in the last 8 days.')
  } else {
    const sum = (k: 'units' | 'gmv' | 'avgUnits' | 'avgGmv') => f.regions.reduce((a, r) => a + r[k], 0)
    const regRows = f.regions.map(r => [titleCase(r.city), num(r.units), num(r.avgUnits), pct(r.units, r.avgUnits), inr(r.gmv), inr(r.avgGmv), pct(r.gmv, r.avgGmv)])
    const regTotal = ['Total', num(sum('units')), num(round(sum('avgUnits'), 1)), pct(sum('units'), sum('avgUnits')), inr(sum('gmv')), inr(sum('avgGmv')), pct(sum('gmv'), sum('avgGmv'))]
    html.push(table(['Region', 'Units', '7-day avg', 'Change', 'MRP value', '7-day avg', 'Change'], regRows, 1, f.regions.length > 1 ? regTotal : undefined))
    html.push(`<p style="color:#666;font-size:12px">7-day avg = average units (and value) a day over ${esc(dayLabel(ymd(new Date(utcDay(f.asOf).getTime() - 7 * DAY))))}–${esc(dayLabel(ymd(new Date(utcDay(f.asOf).getTime() - DAY))))}, the 7 days before ${esc(dayLabel(f.asOf))}.</p>`)
    for (const r of f.regions.length > 1 ? [...regRows, regTotal] : regRows) text.push(`${r[0]}: ${r[1]} units vs ${r[2]} a day (${r[3]}), ${r[4]} vs ${r[5]} (${r[6]})`)
  }

  if (opts.stockAlerts) {
    // Stock first: it's the one you can act on today.
    html.push(`<h3 style="margin:16px 0 4px">Stock needing attention</h3>`)
    text.push('', 'STOCK NEEDING ATTENTION')
    if (f.stockDay === null) {
      html.push(`<p>No stock-on-hand data this run.</p>`); text.push('No stock-on-hand data this run.')
    } else if (!f.stock.length) {
      const ok = `Nothing selling is short — ${f.stockOk} item-city pairs have at least ${LOW_COVER_DAYS} days of stock (stock as of ${dayLabel(f.stockDay)}).`
      html.push(`<p>${esc(ok)}</p>`); text.push(ok)
    } else {
      const rows = f.stock.map(s => [s.name, titleCase(s.city), ISSUE_TEXT[s.issue], num(s.sold14), num(s.backend), num(s.frontend), s.coverDays ? `${num(s.coverDays)} d` : '—'])
      html.push(table(['Item', 'City', 'Issue', 'Sold (14 d)', 'Warehouse', 'Dark stores', 'Cover'], rows, 3))
      html.push(`<p style="color:#666;font-size:12px">Stock as of ${esc(dayLabel(f.stockDay))}. Cover = warehouse + dark-store units ÷ average daily sales over the last 14 days. ${f.stockOk} other selling item-city pairs are fine.</p>`)
      for (const r of rows) text.push(`- ${r[0]} (${r[1]}): ${r[2]} — sold ${r[3]} in 14 d, warehouse ${r[4]}, dark stores ${r[5]}, cover ${r[6]}`)
    }
    if (f.notTracked.length) {
      const n = `Not in Blinkit's stock data, so not checked (${f.notTracked.length} selling): ${f.notTracked.map(x => x.name).join('; ')}.`
      html.push(`<p style="color:#666;font-size:12px">${esc(n)}</p>`); text.push(n)
    }
    if (f.citiesWithoutStock.length) {
      const n = `No Blinkit warehouse in the stock data for: ${f.citiesWithoutStock.map(titleCase).join(', ')}.`
      html.push(`<p style="color:#666;font-size:12px">${esc(n)}</p>`); text.push(n)
    }

  }
  // Day by day, each against the same weekday a week earlier (weekends sell differently).
  html.push(`<h3 style="margin:16px 0 4px">Day by day</h3>`)
  text.push('', 'DAY BY DAY (vs same weekday a week earlier)')
  const dayRows = f.days.map(d => [weekdayLabel(d.day), num(d.units), dayLabel(d.prevDay), num(d.prevUnits), pct(d.units, d.prevUnits)])
  const dayTotal = ['Total — 7 days', num(w.units), '', num(w.prevUnits), pct(w.units, w.prevUnits)]
  html.push(table(['Day', 'Units', 'Week before', 'Units', 'Change'], dayRows, 1, dayTotal))
  for (const r of [...dayRows, dayTotal]) text.push(`${r[0]}: ${r[1]} units vs ${r[3]}${r[2] ? ` on ${r[2]}` : ''} (${r[4]})`)

  html.push(`<h3 style="margin:16px 0 4px">By category</h3>`)
  text.push('', 'BY CATEGORY (last 7 days vs the 7 before)')
  if (!f.categories.length) {
    html.push(`<p>No sales in the last 14 days.</p>`); text.push('No sales in the last 14 days.')
  } else {
    const catRows = f.categories.map(c => [c.name, num(c.units), num(c.prevUnits), pct(c.units, c.prevUnits), inr(c.gmv), inr(c.prevGmv), pct(c.gmv, c.prevGmv)])
    const catTotal = ['Total', num(w.units), num(w.prevUnits), pct(w.units, w.prevUnits), inr(w.gmv), inr(w.prevGmv), pct(w.gmv, w.prevGmv)]
    html.push(table(['Category', 'Units', 'Week before', 'Change', 'MRP value', 'Week before', 'Change'], catRows, 1, catTotal))
    for (const r of [...catRows, catTotal]) text.push(`${r[0]}: ${r[1]} units vs ${r[2]} (${r[3]}), ${r[4]} vs ${r[5]} (${r[6]})`)
  }

  html.push(`<h3 style="margin:16px 0 4px">Top sellers</h3>`)
  text.push('', `TOP SELLERS (${dayLabel(w.from)}–${dayLabel(w.to)})`)
  if (!f.top.length) {
    html.push(`<p>No sales in the last 7 days.</p>`); text.push('No sales in the last 7 days.')
  } else {
    const rows = f.top.map((t, i) => [`${i + 1}. ${t.name}`, num(t.units), num(t.prevUnits), inr(t.gmv), pct(t.units, t.prevUnits)])
    // The total covers EVERY item sold, not just the top ten shown above it.
    const total = [`Total — all ${f.itemsSold} items sold`, num(w.units), num(w.prevUnits), inr(w.gmv), pct(w.units, w.prevUnits)]
    html.push(table(['Item', 'Units', 'Week before', 'MRP value', 'Change'], rows, 1, total))
    for (const r of rows) text.push(`${r[0]}: ${r[1]} units (week before ${r[2]}), ${r[3]} (${r[4]})`)
    text.push(`${total[0]}: ${total[1]} units (week before ${total[2]}), ${total[3]} (${total[4]})`)
  }

  html.push(`<h3 style="margin:16px 0 4px">Biggest drops</h3>`)
  text.push('', `BIGGEST DROPS (${dayLabel(w.from)}–${dayLabel(w.to)} vs the 7 days before)`)
  if (!f.drops.length) {
    html.push(`<p>No item sold fewer units than the week before.</p>`); text.push('No item sold fewer units than the week before.')
  } else {
    const rows = f.drops.map((t, i) => [`${i + 1}. ${t.name}`, num(t.units), num(t.prevUnits), `−${num(t.prevUnits - t.units)}`, pct(t.units, t.prevUnits)])
    html.push(table(['Item', 'Units', 'Week before', 'Drop', 'Change'], rows, 1))
    for (const r of rows) text.push(`${r[0]}: ${r[1]} units (week before ${r[2]}), ${r[3]} (${r[4]})`)
  }

  for (const n of notes) { html.push(`<p style="color:#a15c00;font-size:12px">${esc(n)}</p>`); text.push('', n) }
  const foot = 'From Blinkit\'s partner portal (Sales Details report + Stock on Hand). MRP value is Blinkit\'s retail value, not Mill Story revenue.'
  html.push(`<p style="color:#888;font-size:11px">${esc(foot)}</p>`); text.push('', foot)
  return {
    subject,
    html: `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;color:#1b1b22">${html.join('')}</div>`,
    text: text.join('\n'),
  }
}

// What a failed run tells the recipients. Our own words only — never a portal response body.
const FAILURE_TEXT: Record<string, string> = {
  otp_not_received: 'Blinkit\'s login had lapsed, MFlow asked for a new OTP, and the OTP email did not reach MFlow in time. Check that the Gmail filter still forwards Blinkit OTP emails to the MFlow address.',
  no_token_key: 'the server is missing its BLINKIT_TOKEN_KEY setting, so it cannot store the Blinkit login.',
  no_login_email: 'no Blinkit login email is set.',
  report_not_ready: 'Blinkit did not finish building the sales report in time. Tomorrow\'s run will catch up the missing days.',
  report_failed: 'Blinkit reported that building the sales report failed. Tomorrow\'s run will catch up the missing days.',
  verify_otp_unauthorized: 'Blinkit rejected the OTP MFlow received.',
  no_manufacturer_entity: 'the Blinkit login no longer shows the Mill Story manufacturer account.',
}
export function failureText(code: string): string {
  if (FAILURE_TEXT[code]) return FAILURE_TEXT[code]
  if (code.startsWith('parse_failed:missing_columns:')) return `Blinkit changed the sales report — there is no column for ${code.slice('parse_failed:missing_columns:'.length)}.`
  if (/_network$|_http_5\d\d$/.test(code)) return `Blinkit's portal could not be reached (${code}). Tomorrow's run will catch up the missing days.`
  return `the step "${code}" failed. Details are in the mflow-api log.`
}

// ── Run ──────────────────────────────────────────────────────────────────────────────────────────────

export interface PulseRunResult { orgId: string; status: 'sent' | 'failed' | 'skipped'; reason: string; loggedIn?: boolean; inserted?: number; stockRows?: number }

export async function runBlinkitPulse(orgId: string, opts: { force?: boolean; now?: Date } = {}): Promise<PulseRunResult> {
  const now = opts.now ?? new Date()
  const org = await Organization.findOne({ slug: orgId }).select('settings.blinkitPulse').lean() as any
  const cfg = org?.settings?.blinkitPulse ?? {}
  if (!cfg.enabled) return { orgId, status: 'skipped', reason: 'disabled' }
  const recipients = dedupeEmails(cfg.recipients ?? [])
  if (!recipients.length) return { orgId, status: 'skipped', reason: 'no_recipients' }
  const today = istDay(now)

  await BlinkitSession.updateOne({ orgId }, { $setOnInsert: { orgId } }, { upsert: true })
  const existing = await BlinkitSession.findOne({ orgId }).select('lastPulseDay').lean() as any
  if (!opts.force && existing?.lastPulseDay === today) return { orgId, status: 'skipped', reason: 'already_sent_today' }
  const locked = await BlinkitSession.findOneAndUpdate(
    { orgId, $or: [{ runningSince: null }, { runningSince: { $lt: new Date(now.getTime() - LOCK_STALE_MS) } }] },
    { $set: { runningSince: now } },
  )
  if (!locked) return { orgId, status: 'skipped', reason: 'already_running' }

  const to = istDay(new Date(now.getTime() - DAY))                     // yesterday, IST
  const from = ymd(new Date(utcDay(to).getTime() - (LOOKBACK_DAYS - 1) * DAY))
  const lastRun: Record<string, unknown> = { at: now, salesFrom: from, salesTo: to }
  try {
    const auth = await ensureSession(orgId, String(cfg.loginEmail ?? '').trim())
    lastRun.loggedIn = auth.loggedIn

    const { csv, reportId } = await downloadSalesCsv(auth, from, to)
    lastRun.reportId = reportId
    let parsed
    try { parsed = parseBlinkitSalesCsv(csv) } catch (e) {
      if (e instanceof ChannelSalesParseError) throw new BlinkitPortalError(`parse_failed:${e.message}`)
      throw e
    }
    const ing = await ingestChannelSalesRows(orgId, CHANNEL, parsed.rows, `Blinkit portal report ${reportId}`, parsed.rejected, parsed.window)
    Object.assign(lastRun, { inserted: ing.inserted, unchanged: ing.unchanged, updated: ing.updated })

    const notes: string[] = []
    if (parsed.rejected.length) notes.push(`${parsed.rejected.length} rows of the sales report could not be read and were left out.`)
    let stockDay: string | null = null
    try {
      const soh = await fetchStockOnHand(auth)
      if (soh.rows.length) {
        await BlinkitStock.bulkWrite(soh.rows.map(r => ({
          updateOne: {
            filter: { orgId, snapshotDate: utcDay(r.snapshotDay), facilityId: r.facilityId, itemId: r.itemId },
            update: { $set: { facilityName: r.facilityName, itemName: r.itemName, backendQty: r.backendQty, frontendQty: r.frontendQty } },
            upsert: true,
          },
        })), { ordered: false })
        stockDay = soh.rows.map(r => r.snapshotDay).sort().pop()!
      }
      lastRun.stockRows = soh.rows.length
      if (soh.total > soh.rows.length) notes.push(`Blinkit listed ${soh.total} stock rows but sent ${soh.rows.length}; the stock section may be incomplete.`)
    } catch (e) {
      // Stock is half the pulse, not a reason to withhold the sales half.
      console.error('[blinkit-pulse] stock on hand failed', orgId, e instanceof BlinkitPortalError ? e.code : e)
      if (cfg.stockAlerts) notes.push('Stock on hand could not be read from Blinkit this run.')
    }

    const sales = await ChannelSale.find({ orgId, channel: CHANNEL, saleDate: { $gte: utcDay(from), $lte: utcDay(to) } })
      .select('saleDate channelSku productName city units gmv').lean() as any[]
    const stock = stockDay
      ? await BlinkitStock.find({ orgId, snapshotDate: utcDay(stockDay) }).select('facilityName itemId itemName backendQty frontendQty').lean() as any[]
      : []
    const latestSale = sales.reduce((m, s) => Math.max(m, new Date(s.saleDate).getTime()), 0)
    const asOf = latestSale ? ymd(new Date(Math.min(latestSale, utcDay(to).getTime()))) : to
    const facts = buildPulseFacts({ sales, stock, stockDay, asOf, categoryOf: parsed.categories })
    const mail = pulseEmail(facts, notes, { stockAlerts: !!cfg.stockAlerts })
    const sent = await sendResendEmail(recipients, mail.subject, mail.html, mail.text)
    if (!sent) throw new BlinkitPortalError('email_not_sent')

    await BlinkitSession.updateOne({ orgId }, { $set: { lastRun: { ...lastRun, status: 'sent', reason: 'ok' }, lastPulseDay: today } })
    return { orgId, status: 'sent', reason: 'ok', loggedIn: auth.loggedIn, inserted: ing.inserted, stockRows: Number(lastRun.stockRows ?? 0) }
  } catch (err) {
    const code = err instanceof BlinkitPortalError ? err.code : err instanceof SecretBoxError ? err.message : 'unexpected_error'
    console.error('[blinkit-pulse] run failed', orgId, code, err instanceof BlinkitPortalError ? err.detail : err)
    await BlinkitSession.updateOne({ orgId }, { $set: { lastRun: { ...lastRun, status: 'failed', reason: code } } })
    if (code !== 'email_not_sent') {
      const why = failureText(code)
      await sendResendEmail(recipients, `Blinkit pulse didn't run — ${today}`,
        `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px"><p>Today's Blinkit pulse didn't run: ${esc(why)}</p></div>`,
        `Today's Blinkit pulse didn't run: ${why}`)
    }
    return { orgId, status: 'failed', reason: code }
  } finally {
    await BlinkitSession.updateOne({ orgId }, { $set: { runningSince: null } })
  }
}

export async function runBlinkitPulseAllOrgs(now = new Date()): Promise<PulseRunResult[]> {
  const orgs = await Organization.find({ 'settings.blinkitPulse.enabled': true }).select('slug').lean() as any[]
  const out: PulseRunResult[] = []
  for (const o of orgs) out.push(await runBlinkitPulse(o.slug, { now }))
  return out
}
