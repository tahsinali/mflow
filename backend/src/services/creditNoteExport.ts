import archiver from 'archiver'
import { PassThrough } from 'stream'
import { renderCreditNotePdf } from './creditNotePdf'
import { csvRow } from './bankStatementExport'
import { gstStateName } from './gst'

// The hand-off to the CA (slice 3, D14–D17): a zip of the selected credit notes' PDFs plus ONE schedule CSV
// covering exactly that set — the schedule must match the zip or the CA reconciles against the wrong list.
// MFlow's job ends here (D17); the IRP / GSTR-1 filing lives with the CA.
//
// Deterministic by construction: PDFs render from snapshots with pinned timestamps (D13) and every zip entry
// is dated from its own credit note, so a re-export of the same set is byte-identical (D15).

export const placeOfSupply = (gstin: string | null | undefined): string => {
  const code = String(gstin ?? '').slice(0, 2)
  const name = gstStateName(gstin)
  return name ? `${code}-${name}` : code
}

// IST calendar day of an instant, DD-MM-YYYY. Debit-note dates are calendar days stored at UTC midnight.
const istDay = (d: Date | string | null | undefined) => {
  if (!d) return ''
  const x = new Date(new Date(d).getTime() + 5.5 * 3600_000)
  return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()}`
}
const calDay = (d: Date | string | null | undefined) => {
  if (!d) return ''
  const x = new Date(d)
  return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()}`
}

// 'YYYY-MM-DD' (an IST calendar day) → the instant that day starts in IST. null on junk.
export function istDayStart(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ''))
  if (!m) return null
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 5.5 * 3600_000
  const back = new Date(t + 5.5 * 3600_000)
  return back.getUTCDate() === Number(m[3]) ? new Date(t) : null
}

// CN/26-27/0001 → CN-CN_26-27_0001.pdf (kept as it was); FCN/26-27/0001 → FCN_26-27_0001.pdf.
export const pdfName = (cn: { creditNoteNo: string }) => {
  const safe = String(cn.creditNoteNo).replace(/[^\w.-]/g, '_')
  return safe.startsWith('FCN') ? `${safe}.pdf` : `CN-${safe}.pdf`
}

// Pure: the non-GST credit notes (promotion discounts) as their own list — never in the GSTR-1 schedule.
export function buildNonGstSchedule(rows: any[]): string {
  const head = ['Customer GSTIN', 'Customer name', 'Credit note no', 'Credit note date', 'Description', 'Amount', 'Adjustment',
    'Total', 'Against invoice no', 'Invoice date', 'Debit note no', 'Debit note date', 'PDF file']
  const out = [csvRow(head)]
  for (const r of rows) {
    const t = r.totals ?? {}
    out.push(csvRow([
      r.party?.gstin ?? r.clientGstin, r.party?.name ?? r.clientName, r.creditNoteNo, istDay(r.creditNoteDate),
      (r.lines ?? []).map((l: any) => l.productLabel).join('; '), t.taxable, t.adjustment ?? 0, t.total,
      r.invoiceNo, istDay(r.invoiceDate), r.debitNote?.number, calDay(r.debitNote?.date), pdfName(r),
    ]))
  }
  return out.join('\n') + '\n'
}

// Pure: the schedule. One row per credit note, columns in GSTR-1 Table 9B (CDNR) order plus the debit-note
// trail. Note type is always C (credit); single-rate notes only (taxShape refuses mixed rates at confirm).
export function buildSchedule(rows: any[]): string {
  const head = [
    'Recipient GSTIN', 'Recipient name', 'Credit note no', 'Credit note date', 'Note type', 'Place of supply',
    'Reverse charge', 'Note supply type', 'Note value', 'Rate', 'Taxable value', 'IGST', 'CGST', 'SGST', 'Cess',
    'Original invoice no', 'Original invoice date', 'Debit note no', 'Debit note date', 'Customer PO', 'PDF file',
  ]
  const out = [csvRow(head)]
  for (const r of rows) {
    const t = r.totals ?? {}
    out.push(csvRow([
      r.party?.gstin ?? r.clientGstin, r.party?.name ?? r.clientName, r.creditNoteNo, istDay(r.creditNoteDate), 'C',
      placeOfSupply(r.party?.gstin ?? r.clientGstin), 'N', 'Regular B2B', t.total, r.lines?.[0]?.gstRate ?? '',
      t.taxable, t.igst ?? 0, t.cgst ?? 0, t.sgst ?? 0, 0,
      r.invoiceNo, istDay(r.invoiceDate), r.debitNote?.number, calDay(r.debitNote?.date), r.debitNote?.poNo ?? '', pdfName(r),
    ]))
  }
  return out.join('\n') + '\n'
}

// Build the zip in memory (a month is a handful of ~3KB PDFs) so the caller can stamp the freeze only AFTER
// the whole archive exists — a failed build must never mark rows as sent.
export async function buildExportZip(rows: any[], scheduleName: string, nonGstName = 'non-gst-credit-notes.csv'): Promise<Buffer> {
  const zip = archiver('zip', { zlib: { level: 9 } })
  const sink = new PassThrough()
  const chunks: Buffer[] = []
  sink.on('data', c => chunks.push(c))
  const done = new Promise<Buffer>((resolve, reject) => {
    sink.on('end', () => resolve(Buffer.concat(chunks)))
    zip.on('error', reject)
  })
  zip.pipe(sink)
  const latest = rows.reduce((m, r) => Math.max(m, new Date(r.confirmedAt ?? r.creditNoteDate).getTime()), 0)
  for (const r of rows) zip.append(await renderCreditNotePdf(r), { name: pdfName(r), date: new Date(r.confirmedAt ?? r.creditNoteDate) })
  const gst = rows.filter(r => r.kind !== 'non_gst'), nonGst = rows.filter(r => r.kind === 'non_gst')
  if (gst.length || !nonGst.length) zip.append(buildSchedule(gst), { name: scheduleName, date: new Date(latest || 0) })
  if (nonGst.length) zip.append(buildNonGstSchedule(nonGst), { name: nonGstName, date: new Date(latest || 0) })
  await zip.finalize()
  return done
}
