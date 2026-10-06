import PDFDocument from 'pdfkit'
import type { Response } from 'express'
import { sectionBar, D, N } from './pdfPrimitives'

export const csvCell = (v: unknown) => {
  const raw = v === null || v === undefined ? '' : String(v)
  // OWASP CSV-injection defense: neutralize leading formula characters before quote/comma/newline escaping
  const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
export const csvRow = (cells: unknown[]) => cells.map(csvCell).join(',')

export function buildSummaryCsv(agg: any): string {
  const rows: string[] = [`Bank statement summary,${agg.month}`, '', 'Direction,Category,Amount']
  for (const [key, v] of Object.entries(agg.byCategory.in)) rows.push(csvRow(['IN', (v as any).label, (v as any).amount]))
  for (const [key, v] of Object.entries(agg.byCategory.out)) rows.push(csvRow(['OUT', (v as any).label, (v as any).amount]))
  rows.push('', csvRow(['', 'Total in', agg.inSum]), csvRow(['', 'Total out', agg.outSum]),
    csvRow(['', 'Bank net (excl transfers)', agg.bankNet]), csvRow(['', 'MFlow net', agg.mflowNet]),
    csvRow(['', 'Delta', agg.delta]), csvRow(['', 'Approx match', agg.match ? 'YES' : 'NO']))
  rows.push('', 'Account,Opening,Closing')
  for (const a of agg.accounts) rows.push(csvRow([a.accountLabel, a.openingBalance, a.closingBalance]))
  rows.push(csvRow(['Closing balance (sum)', '', agg.closingSum]))
  return rows.join('\n')
}

export function buildLedgerCsv(statements: any[]): string {
  const rows: string[] = ['Date,Account,Description,Counterparty,Direction,Amount,Category,Transfer']
  for (const s of statements) for (const l of (s.lines ?? [])) {
    const d = l.date ? new Date(l.date).toISOString().slice(0, 10) : ''
    rows.push(csvRow([d, s.accountLabel, l.description, l.counterparty ?? '', l.direction, l.amount, l.categoryLabel ?? '', l.isTransfer ? 'yes' : '']))
  }
  return rows.join('\n')
}

export function streamSummaryPdf(res: Response, agg: any): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="statement-${agg.month}-summary.pdf"`)
  doc.pipe(res)
  const L = doc.page.margins.left, W = doc.page.width - L * 2
  doc.fontSize(16).font('Helvetica-Bold').text(`Bank Statement — ${agg.month}`, L, doc.y)
  doc.moveDown(0.5)
  sectionBar(doc, 'MONEY IN', L, doc.y, W); doc.moveDown(1)
  for (const v of Object.values(agg.byCategory.in)) doc.font('Helvetica').fontSize(9).text(`${D((v as any).label)}   ₹${N((v as any).amount)}`, L, doc.y)
  doc.moveDown(0.5); sectionBar(doc, 'MONEY OUT', L, doc.y, W); doc.moveDown(1)
  for (const v of Object.values(agg.byCategory.out)) doc.font('Helvetica').fontSize(9).text(`${D((v as any).label)}   ₹${N((v as any).amount)}`, L, doc.y)
  doc.moveDown(0.5); sectionBar(doc, 'NET & HANDSHAKE', L, doc.y, W); doc.moveDown(1)
  doc.font('Helvetica').fontSize(9)
  doc.text(`Bank net (excl transfers): ₹${N(agg.bankNet)}`, L)
  doc.text(`MFlow net: ₹${N(agg.mflowNet)}   ·   Δ ₹${N(agg.delta)}   ·   ${agg.match ? 'approx match ✓' : 'mismatch ⚠'}`, L)
  doc.text(`Closing balance (sum of accounts): ₹${N(agg.closingSum)}`, L)
  doc.end()
}

export function streamLedgerPdf(res: Response, month: string, statements: any[]): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="statement-${month}-ledger.pdf"`)
  doc.pipe(res)
  const L = doc.page.margins.left
  doc.fontSize(16).font('Helvetica-Bold').text(`Bank Statement Ledger — ${month}`, L, doc.y); doc.moveDown(0.5)
  doc.fontSize(8).font('Helvetica')
  for (const s of statements) {
    doc.font('Helvetica-Bold').fontSize(9).text(s.accountLabel, L); doc.font('Helvetica').fontSize(8)
    for (const l of (s.lines ?? [])) {
      const d = l.date ? new Date(l.date).toISOString().slice(0, 10) : '—'
      doc.text(`${d}  ${l.direction === 'in' ? '+' : '−'}₹${N(l.amount)}  ${D(l.categoryLabel)}  ${D(l.counterparty)}  ${D(l.description)}`, L, doc.y, { width: doc.page.width - L * 2 })
    }
    doc.moveDown(0.5)
  }
  doc.end()
}
