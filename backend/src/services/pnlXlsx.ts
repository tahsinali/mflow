import ExcelJS from 'exceljs'
import type { PnlReport, RevenueRow } from './pnl'

// The MIS as a formatted Excel workbook: a Summary sheet with the Combined column of every chosen month side by side
// (₹ and % of revenue), then one sheet per month with every channel. Built from the same reports the page shows, so
// the file and the screen can never disagree.

const INR = '#,##0;[Red]-#,##0'
const PCT = '0.0%;[Red]-0.0%'
const GREEN = 'FF1F6F4A'
const GREEN_SOFT = 'FFE8F3EC'
const GREY_SOFT = 'FFF3F4F6'
const thin = { style: 'thin' as const, color: { argb: 'FFD1D5DB' } }

export const monthName = (m: string) => {
  const [y, mo] = m.split('-').map(Number)
  return new Date(Date.UTC(y, mo - 1, 1)).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })
}

const TIER_LABEL: Record<string, string> = { cm1: 'CM1 · Variable Production', cm2: 'CM2 · Channel Costs', overhead: 'Overhead · Fixed Operating' }

type Row = { kind: 'revenue' | 'tier' | 'line' | 'subtotal'; key: string; label: string }

// How Revenue is reached; the GST row is shown as a deduction.
const INCOME: Record<string, { label: string; of: (r: PnlReport) => RevenueRow; sign: 1 | -1 }> = {
  'rev:product': { label: 'Product Sales (incl. GST)', of: r => r.revenue.productSales, sign: 1 },
  'rev:gst': { label: 'Less: GST', of: r => r.revenue.gst, sign: -1 },
  'rev:byproduct': { label: 'By-Product Sales', of: r => r.revenue.byProduct, sign: 1 },
  'rev:total': { label: 'Revenue', of: r => r.revenue, sign: 1 },
}

// The row order of one report: income down to revenue, then each tier's header, its lines and its subtotal.
function rowsOf(r: PnlReport): Row[] {
  const out: Row[] = Object.entries(INCOME).map(([key, x]) => ({ kind: key === 'rev:total' ? 'revenue' : 'line', key, label: x.label }))
  let tier: string | null = null
  for (const l of r.lines) {
    if (l.kind === 'line' && l.tier !== tier) { tier = l.tier; out.push({ kind: 'tier', key: `tier:${tier}`, label: TIER_LABEL[tier] ?? tier }) }
    out.push({ kind: l.kind === 'subtotal' ? 'subtotal' : 'line', key: l.key, label: l.label })
  }
  return out
}

function styleTitle(ws: ExcelJS.Worksheet, title: string, sub: string, width: number) {
  ws.mergeCells(1, 1, 1, width)
  ws.getCell(1, 1).value = title
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: GREEN } }
  ws.mergeCells(2, 1, 2, width)
  ws.getCell(2, 1).value = sub
  ws.getCell(2, 1).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } }
}

function styleHeader(row: ExcelJS.Row) {
  row.eachCell(c => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GREEN } }
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
    c.border = { top: thin, bottom: thin, left: thin, right: thin }
  })
  row.height = 30
}

function styleBody(row: ExcelJS.Row, kind: Row['kind'], width: number) {
  for (let i = 1; i <= width; i++) {
    const c = row.getCell(i)
    c.border = { bottom: thin }
    if (kind === 'tier') {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GREY_SOFT } }
      c.font = { bold: true, size: 9, color: { argb: GREEN } }
    } else if (kind === 'subtotal' || kind === 'revenue') {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GREEN_SOFT } }
      c.font = { bold: true }
      c.border = { top: { style: 'thin', color: { argb: GREEN } }, bottom: { style: 'thin', color: { argb: GREEN } } }
    }
  }
  if (kind === 'line') row.getCell(1).alignment = { indent: 1 }
}

// Two entities of one client (Firstclub Karnataka and Telangana) share a name: tell them apart by the GSTIN's state.
const STATE: Record<string, string> = { '29': 'Karnataka', '36': 'Telangana', '27': 'Maharashtra', '07': 'Delhi', '33': 'Tamil Nadu' }
function channelNames(r: PnlReport): string[] {
  const count = new Map<string, number>()
  for (const c of r.channels) count.set(c.name, (count.get(c.name) ?? 0) + 1)
  return r.channels.map(c => (count.get(c.name)! > 1 && /^\d{2}/.test(c.key)) ? `${c.name} (${STATE[c.key.slice(0, 2)] ?? c.key.slice(0, 2)})` : c.name)
}

function valueOf(r: PnlReport, key: string, ch: string | null): number {
  const inc = INCOME[key]
  if (inc) return inc.sign * (ch ? inc.of(r).cells[ch] ?? 0 : inc.of(r).combined) || 0   // || 0: no "-0"
  const l = r.lines.find(x => x.key === key)
  if (!l) return 0
  return ch ? l.cells[ch] ?? 0 : l.combined
}

export async function buildPnlWorkbook(reports: PnlReport[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'MFlow'
  wb.created = new Date()
  const basis = 'Revenue is after GST and includes by-product sales; every % is of that revenue.'
  const generated = `Generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST. ${basis}`
  const rows = rowsOf(reports[0])

  // ── Summary: Combined per month ───────────────────────────────────────────────
  const sum = wb.addWorksheet('Summary', { views: [{ state: 'frozen', xSplit: 1, ySplit: 4 }] })
  const width = 1 + reports.length * 2
  styleTitle(sum, `MIS — ${monthName(reports[0].month)}${reports.length > 1 ? ` to ${monthName(reports[reports.length - 1].month)}` : ''} (all channels combined)`, generated, width)
  const h1 = sum.getRow(4)
  h1.getCell(1).value = 'Line'
  reports.forEach((r, i) => {
    sum.mergeCells(3, 2 + i * 2, 3, 3 + i * 2)
    const top = sum.getCell(3, 2 + i * 2)
    top.value = monthName(r.month)
    h1.getCell(2 + i * 2).value = '₹'
    h1.getCell(3 + i * 2).value = '% rev'
  })
  styleHeader(sum.getRow(3)); styleHeader(h1)
  sum.getCell(3, 1).fill = { type: 'pattern', pattern: 'none' }
  for (const rw of rows) {
    const row = sum.addRow([rw.label])
    if (rw.kind !== 'tier') reports.forEach((r, i) => {
      const v = valueOf(r, rw.key, null)
      const rev = r.revenue.combined
      row.getCell(2 + i * 2).value = Math.round(v)
      row.getCell(2 + i * 2).numFmt = INR
      row.getCell(3 + i * 2).value = rev > 0 ? v / rev : 0
      row.getCell(3 + i * 2).numFmt = PCT
    })
    styleBody(row, rw.kind, width)
  }
  sum.getColumn(1).width = 34
  for (let i = 2; i <= width; i++) sum.getColumn(i).width = i % 2 === 0 ? 14 : 9

  // ── One sheet per month: every channel ───────────────────────────────────────
  for (const r of reports) {
    const ws = wb.addWorksheet(monthName(r.month), { views: [{ state: 'frozen', xSplit: 1, ySplit: 3 }] })
    const chans = r.channels
    const w = chans.length + 3
    styleTitle(ws, `MIS — ${monthName(r.month)}`, generated, w)
    const head = ws.getRow(3)
    head.values = ['Line', ...channelNames(r), 'Combined', '% rev']
    styleHeader(head)
    for (const rw of rows) {
      const row = ws.addRow([rw.label])
      if (rw.kind !== 'tier') {
        chans.forEach((c, i) => { const cell = row.getCell(2 + i); cell.value = Math.round(valueOf(r, rw.key, c.key)); cell.numFmt = INR })
        const comb = valueOf(r, rw.key, null)
        row.getCell(chans.length + 2).value = Math.round(comb); row.getCell(chans.length + 2).numFmt = INR
        row.getCell(chans.length + 3).value = r.revenue.combined > 0 ? comb / r.revenue.combined : 0
        row.getCell(chans.length + 3).numFmt = PCT
      }
      styleBody(row, rw.kind, w)
      if (rw.kind !== 'tier') row.getCell(chans.length + 2).font = { bold: true }
    }
    // Each channel's own % of its revenue, for the margin lines — the comparison people read across columns.
    ws.addRow([])
    const pctHead = ws.addRow(['Margin % of channel revenue'])
    pctHead.getCell(1).font = { bold: true, color: { argb: GREEN } }
    for (const key of ['raw_material', 'cm1', 'cm2', 'ebitda']) {
      const l = r.lines.find(x => x.key === key)
      if (!l) continue
      const row = ws.addRow([l.label])
      chans.forEach((c, i) => {
        const rev = r.revenue.cells[c.key] ?? 0
        const cell = row.getCell(2 + i)
        cell.value = rev > 0 ? (l.cells[c.key] ?? 0) / rev : null
        cell.numFmt = PCT
      })
      row.getCell(chans.length + 2).value = r.revenue.combined > 0 ? l.combined / r.revenue.combined : null
      row.getCell(chans.length + 2).numFmt = PCT
      row.getCell(1).alignment = { indent: 1 }
    }
    ws.getColumn(1).width = 34
    for (let i = 2; i <= w; i++) ws.getColumn(i).width = i === w ? 9 : 15
  }

  return Buffer.from(await wb.xlsx.writeBuffer())
}
