import { channelInfo } from './channelSalesChannels'
import PDFDocument from 'pdfkit'
import type { Response } from 'express'
import type { ChannelSalesAnalytics, PeriodPoint } from './channelSalesAnalytics'

// A printable version of the Channel Sales page. Same numbers, same vocabulary, same caveats — the
// PDF is what gets forwarded to people who never open the app, so anything the screen qualifies
// ("GMV is retail value, not our revenue"; "WoW/MoM are all-time, Trend is the window") has to be
// qualified here too, or the caveat is lost exactly where it matters most.
//
// Landscape, because the products table is the point of the document and it has eleven columns.

const INK = '#111827', MUTED = '#6b7280', LINE = '#e5e7eb'
const SLATE = '#1f2937'
const GREEN = '#15803d', RED = '#b91c1c'
const PH = '—'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const day = (s: string | null | undefined): string => {
  if (!s) return PH
  const d = new Date(`${s}T12:00:00Z`)
  return isNaN(d.getTime()) ? PH : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}
const n0 = (v: number) => Math.round(v).toLocaleString('en-IN')
const inr = (v: number) => `INR ${Math.round(v).toLocaleString('en-IN')}`
const pct = (v: number) => `${(v * 100).toFixed(1)}%`
const signed = (v: number | null): string => v === null ? PH : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`
const toneOf = (v: number | null) => v === null ? MUTED : v > 0 ? GREEN : v < 0 ? RED : INK

// The screen strips the repeated brand prefix so the table reads as products; so does the print.
const shortName = (s: string) => s.replace(/^Mill Story\s+(Mill Story\s+)?/i, '').trim() || s

// Growth that has no percentage means one of three things, and "—" told the reader they were the
// same. Print the word instead, exactly as the table's chips do.
const STATUS_WORD: Record<string, string> = {
  new: 'new', resumed: 'back', dormant: 'dormant', no_prior: 'no prior',
}
const growthText = (p: number | null, status: string): string =>
  status === 'change' && p !== null ? signed(p) : (STATUS_WORD[status] ?? PH)

export const channelSalesPdfFilename = (a: ChannelSalesAnalytics, city: string, channel = 'firstclub'): string => {
  const w = a.window ? `${a.window.from}_${a.window.to}` : 'empty'
  const c = city && city !== 'ALL' ? `-${city.toLowerCase()}` : ''
  return `channel-sales-${channel === 'firstclub' ? '' : `${channel}-`}${w}${c}.pdf`.replace(/[^\w.-]/g, '_')
}

function ensure(doc: PDFKit.PDFDocument, need: number): void {
  if (doc.y + need > doc.page.height - doc.page.margins.bottom) doc.addPage()
}
function header(doc: PDFKit.PDFDocument, label: string, L: number, W: number): void {
  ensure(doc, 40)
  doc.moveDown(0.5)
  const y = doc.y
  doc.roundedRect(L, y, W, 20, 3).fill(SLATE)
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(9.5).text(label.toUpperCase(), L + 8, y + 5.5, { width: W - 16 })
  doc.fillColor(INK).font('Helvetica')
  doc.y = y + 26
}
function note(doc: PDFKit.PDFDocument, text: string, L: number, W: number): void {
  ensure(doc, 16)
  doc.fontSize(8).font('Helvetica-Oblique').fillColor(MUTED).text(text, L, doc.y, { width: W })
  doc.fillColor(INK).font('Helvetica')
}

// Truncate to a pixel width in the CURRENT font, appending an ellipsis.
function clip(doc: PDFKit.PDFDocument, text: string, width: number): string {
  if (doc.widthOfString(text) <= width) return text
  let t = text
  while (t.length > 1 && doc.widthOfString(`${t}…`) > width) t = t.slice(0, -1)
  return `${t}…`
}

interface Col {
  label: string
  width: number
  align?: 'left' | 'right'
  color?: (r: any) => string
  /** Draw the cell yourself (a sparkline) instead of printing the string. */
  draw?: (doc: PDFKit.PDFDocument, row: any, x: number, y: number) => void
  /** Left padding, to keep a left-aligned column clear of the right-aligned one before it. */
  indent?: number
}

// The same shape the screen draws: weekly units/day, scaled to the product's own maximum so the line
// shows direction rather than size. Under two points there is no line to draw.
function sparkline(doc: PDFKit.PDFDocument, values: number[], x: number, y: number, w: number): void {
  if (!values || values.length < 2) return
  const h = 9
  const max = Math.max(...values)
  const px = (i: number) => x + (i * w) / (values.length - 1)
  const py = (v: number) => y + h - (max > 0 ? (v / max) * h : 0)
  doc.save().strokeColor(MUTED).lineWidth(0.7).lineJoin('round')
  values.forEach((v, i) => (i ? doc.lineTo(px(i), py(v)) : doc.moveTo(px(i), py(v))))
  doc.stroke()
  doc.circle(px(values.length - 1), py(values[values.length - 1]), 1.1).fillColor(INK).fill()
  doc.restore().fillColor(INK)
}
/** A plain zebra-free table with a ruled header. Repeats its header on every page it spills onto —
 *  a column of bare numbers on page 2 with no headings is unreadable. */
function table<T>(
  doc: PDFKit.PDFDocument, cols: Col[], rows: T[], cell: (r: T, i: number) => string[], L: number,
): void {
  const drawHead = () => {
    const y = doc.y
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor(MUTED)
    let x = L
    cols.forEach(c => {
      const pad = c.indent ?? 0
      // Never wrap a heading: a second line lands on top of the first data row.
      doc.text(c.label.toUpperCase(), x + pad, y, { width: c.width - pad, align: c.align ?? 'right', lineBreak: false })
      x += c.width
    })
    doc.y = y + 11
    doc.strokeColor(LINE).lineWidth(0.5).moveTo(L, doc.y).lineTo(x, doc.y).stroke()
    doc.y += 3
    doc.fillColor(INK).font('Helvetica')
  }
  drawHead()
  rows.forEach((r, i) => {
    if (doc.y + 13 > doc.page.height - doc.page.margins.bottom) { doc.addPage(); drawHead() }
    const vals = cell(r, i)
    const y = doc.y
    doc.fontSize(8).font('Helvetica')
    let x = L
    cols.forEach((c, ci) => {
      if (c.draw) { c.draw(doc, r, x, y); x += c.width; return }
      doc.fillColor(c.color ? c.color(r) : INK)
      // Clip to the column ourselves. pdfkit's own ellipsis still wrapped long product names onto a
      // second line, which then overprinted the row below — every row must be exactly one line.
      doc.text(clip(doc, vals[ci] ?? '', c.width - 6), x, y, { width: c.width, align: c.align ?? 'right', lineBreak: false })
      x += c.width
    })
    doc.fillColor(INK)
    doc.y = y + 12
  })
}

function periodTable(doc: PDFKit.PDFDocument, points: PeriodPoint[], L: number): void {
  const cols: Col[] = [
    { label: 'Period', width: 110, align: 'left' },
    { label: 'Days', width: 50 },
    { label: 'Units', width: 70 },
    { label: 'Units/day', width: 70 },
    { label: 'GMV', width: 90 },
    { label: 'Change', width: 70, color: (r: PeriodPoint) => toneOf(r.changePct) },
  ]
  table(doc, cols, points, p => [
    `${p.label}${p.complete ? '' : ' (partial)'}`,
    String(p.days), n0(p.units), p.perDay.toFixed(1), inr(p.gmv), signed(p.changePct),
  ], L)
}

export function streamChannelSalesPdf(
  res: Response, a: ChannelSalesAnalytics, opts: { city: string; channel?: string; insight?: string | null },
): void {
  const ch = channelInfo(opts.channel ?? 'firstclub')
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${channelSalesPdfFilename(a, opts.city, opts.channel)}"`)
  doc.pipe(res)

  const L = doc.page.margins.left
  const R = doc.page.width - doc.page.margins.right
  const W = R - L
  const scope = opts.city && opts.city !== 'ALL' ? opts.city : 'All cities'

  // ── Letterhead ──
  const top = doc.y
  doc.fontSize(17).font('Helvetica-Bold').fillColor(INK).text(`Channel Sales — ${ch.name}`, L, top, { width: W })
  doc.fontSize(9).font('Helvetica').fillColor(MUTED).text(
    a.window
      ? `${day(a.window.from)} – ${day(a.window.to)} · ${a.window.days} days · ${scope}`
      : `No data in range · ${scope}`,
    L, top + 22, { width: W })
  doc.fontSize(8).text(
    `Generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
    L, top, { width: W, align: 'right' })
  doc.fillColor(INK)
  doc.y = top + 40
  doc.strokeColor(SLATE).lineWidth(1.2).moveTo(L, doc.y).lineTo(R, doc.y).stroke()
  doc.moveDown(0.4)

  if (!a.window) {
    note(doc, 'No sales rows fall inside this range. Widen the date filter, or upload a report.', L, W)
    doc.end()
    return
  }

  // ── Summary ──
  header(doc, 'Summary', L, W)
  const tiles: [string, string, string][] = [
    ['Units sold', n0(a.summary.units), `${a.summary.unitsPerDay.toFixed(0)}/day average`],
    ['GMV (retail)', inr(a.summary.gmv), `${inr(a.summary.avgPrice)} average per unit`],
    ['Products', String(a.summary.products), `${a.summary.channelSkus} listings`],
    ['Top 5 share', pct(a.summary.top5UnitsShare), 'of units'],
  ]
  const tw = W / tiles.length
  const ty = doc.y
  tiles.forEach(([label, value, sub], i) => {
    const x = L + i * tw
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor(MUTED).text(label.toUpperCase(), x, ty, { width: tw - 10 })
    doc.fontSize(15).font('Helvetica-Bold').fillColor(INK).text(value, x, ty + 11, { width: tw - 10 })
    doc.fontSize(8).font('Helvetica').fillColor(MUTED).text(sub, x, ty + 29, { width: tw - 10 })
  })
  doc.fillColor(INK)
  doc.y = ty + 44
  note(doc, ch.gmvNote, L, W)

  if (opts.insight) {
    header(doc, 'What this says', L, W)
    note(doc, 'Written from the figures in this report — every number here is computed, not estimated.', L, W)
    doc.moveDown(0.2)
    opts.insight.split('\n').map(s => s.trim()).filter(Boolean).forEach(line => {
      ensure(doc, 22)
      doc.fontSize(8.5).font('Helvetica').fillColor(INK)
        .text(line.replace(/^[-*]\s*/, '•  '), L, doc.y, { width: W })
      doc.moveDown(0.15)
    })
  }

  // ── Products ──
  const cityCols = a.cities.slice(0, 3).map(c => c.city)
  header(doc, `Products (${a.products.length})`, L, W)
  note(doc, 'WoW and MoM compare the latest week (of 4 days or more) and month against the one before, across ALL history — they do not move with the date range above. Trend is the growth implied by a line fitted through this range’s WEEKLY units/day points, and Weekly draws those points.', L, W)
  doc.moveDown(0.2)

  // The numeric columns have fixed widths; the product name absorbs whatever is left, so adding a
  // third city narrows the names instead of pushing a column off the page.
  const CITY_W = 46
  const SPARK_COL = 74
  const numeric: Col[] = [
    { label: 'Units', width: 50 },
    { label: 'GMV', width: 76 },
    { label: 'Share', width: 40 },
    { label: 'WoW', width: 46, color: (p: any) => p.wowStatus === 'change' ? toneOf(p.wowPct) : MUTED },
    { label: 'MoM', width: 46, color: (p: any) => p.momStatus === 'change' ? toneOf(p.momPct) : MUTED },
    { label: 'Since start', width: 50, color: (p: any) => toneOf(p.sinceStartPct) },
    { label: 'Avg price', width: 52 },
    { label: 'Active/day', width: 58 },
  ]
  const nameW = W - numeric.reduce((t, c) => t + c.width, 0) - cityCols.length * CITY_W - SPARK_COL
  const cols: Col[] = [
    { label: 'Product', width: nameW, align: 'left' },
    ...numeric,
    // Indented by 10 so neither the line nor its header runs into the right-aligned column before it.
    { label: 'Weekly', width: SPARK_COL, align: 'left', indent: 10,
      draw: (doc2, p: any, x, y) => sparkline(doc2, p.weeklyPerDay, x + 10, y, SPARK_COL - 16) },
    ...cityCols.map(c => ({ label: c, width: CITY_W } as Col)),
  ]
  table(doc, cols, a.products, p => [
    shortName(p.productName),
    n0(p.units), inr(p.gmv), pct(p.unitsShare),
    growthText(p.wowPct, p.wowStatus), growthText(p.momPct, p.momStatus),
    p.sinceStartPct === null ? PH : signed(p.sinceStartPct),
    inr(p.avgPrice), `${p.unitsPerActiveDay.toFixed(1)} (${p.activeDays}d)`,
    '',   // the sparkline column draws itself
    ...cityCols.map(c => n0(p.cities.find(x => x.city === c)?.units ?? 0)),
  ], L)

  // ── Categories ──
  header(doc, `Categories (${a.categories.length})`, L, W)
  note(doc, 'Keyword groups on the channel’s listing name. Both shares are shown side by side because the gap between them is price point, not performance: a cheap 100g line must hold more of the units than of the value.', L, W)
  doc.moveDown(0.2)
  table(doc, [
    { label: 'Category', width: 170, align: 'left' },
    { label: 'Prods', width: 45 },
    { label: 'Units', width: 60 },
    { label: 'Units share', width: 66 },
    { label: 'GMV', width: 82 },
    { label: 'GMV share', width: 62 },
    { label: 'Avg price', width: 60 },
    { label: 'Per day', width: 52 },
    { label: 'WoW', width: 48, color: (c: any) => c.wowStatus === 'change' ? toneOf(c.wowPct) : MUTED },
    { label: 'MoM', width: 48, color: (c: any) => c.momStatus === 'change' ? toneOf(c.momPct) : MUTED },
    { label: 'Since start', width: 50, color: (c: any) => toneOf(c.sinceStartPct) },
    { label: 'Weekly', width: 74, align: 'left', indent: 10,
      draw: (doc2, c: any, x, y) => sparkline(doc2, c.weeklyPerDay, x + 10, y, 58) },
  ], a.categories, c => [
    c.category, String(c.products), n0(c.units), pct(c.unitsShare), inr(c.gmv), pct(c.gmvShare),
    inr(c.avgPrice), c.unitsPerDay.toFixed(1),
    growthText(c.wowPct, c.wowStatus), growthText(c.momPct, c.momStatus),
    c.sinceStartPct === null ? PH : signed(c.sinceStartPct), '',
  ], L)

  // ── Cities ──
  if (a.cities.length > 1) {
    header(doc, 'Cities', L, W)
    table(doc, [
      { label: 'City', width: 120, align: 'left' },
      { label: 'Units', width: 80 },
      { label: 'Share', width: 60 },
      { label: 'GMV', width: 100 },
    ], a.cities, c => [
      c.city, n0(c.units),
      pct(a.summary.units ? c.units / a.summary.units : 0), inr(c.gmv),
    ], L)
  }

  // ── Movers ──
  if (a.movers.split) {
    const s = a.movers.split
    header(doc, 'Gaining and slowing', L, W)
    note(doc, `${day(s.recentFrom)}–${day(s.recentTo)} against ${day(s.priorFrom)}–${day(s.priorTo)}, on units per day.`, L, W)
    doc.moveDown(0.2)
    const movers = [...a.movers.risers, ...a.movers.fallers]
    table(doc, [
      { label: 'Product', width: 220, align: 'left' },
      { label: 'Prior/day', width: 70 },
      { label: 'Recent/day', width: 70 },
      { label: 'Change', width: 70, color: (m: any) => toneOf(m.changePct) },
      { label: 'Prior units', width: 70 },
      { label: 'Recent units', width: 80 },
    ], movers, m => [
      shortName(m.productName), m.priorPerDay.toFixed(1), m.recentPerDay.toFixed(1),
      signed(m.changePct), n0(m.priorUnits), n0(m.recentUnits),
    ], L)
  }

  // ── Periods ──
  header(doc, 'By week (selected range)', L, W)
  periodTable(doc, a.periods.weekly, L)
  header(doc, 'By month (selected range)', L, W)
  periodTable(doc, a.periods.monthly, L)

  doc.end()
}
