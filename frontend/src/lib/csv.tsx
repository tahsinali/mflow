import { Download } from 'lucide-react'

// Client-side CSV export shared by the inventory stock pages. Serializes the rows already loaded on
// the page (so the file matches exactly what's on screen) and triggers a browser download — no server
// round-trip, org-scoping is inherited from whatever the page fetched.

export type CsvCol<T> = { header: string; value: (row: T) => string | number | null | undefined }

// RFC-4180-ish: quote any field containing a comma, quote, or newline; double embedded quotes. CRLF
// line breaks + a UTF-8 BOM (added at download) so Excel opens it cleanly.
export function toCsv<T>(rows: T[], cols: CsvCol<T>[]): string {
  const esc = (v: string | number | null | undefined) => {
    let s = v == null ? '' : String(v)
    // CSV formula-injection guard: a spreadsheet runs a cell that starts with = + - @ (or a tab/CR) as
    // a formula, so an attacker-controlled field (a material name, SKU, batch ref…) could exfiltrate or
    // execute on open. Only string cells can carry such a payload — numbers are safe and guarding them
    // would turn a negative on-hand into text — so neutralize just those with a leading single quote.
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [cols.map(c => esc(c.header)).join(',')]
  for (const r of rows) lines.push(cols.map(c => esc(c.value(r))).join(','))
  return lines.join('\r\n')
}

export function downloadCsv(filename: string, csv: string) {
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export const csvStamp = () => new Date().toISOString().slice(0, 10) // YYYY-MM-DD for the filename

// Round a kg figure to 2 dp for export ('' for non-finite so the cell is blank, not "NaN").
export const kg2 = (n: number | null | undefined) =>
  n != null && Number.isFinite(n) ? Math.round(n * 100) / 100 : ''

// Display a kg figure with one decimal + Indian thousands separators (e.g. 1,234.5). '0.0' for non-finite.
export const kg1 = (n: number | null | undefined) =>
  n != null && Number.isFinite(n) ? n.toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '0.0'

export function CsvButton({ onClick, label = 'Download CSV', disabled }: { onClick: () => void; label?: string; disabled?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled}
      className="inline-flex items-center gap-1 text-xs font-medium text-gray-600 border border-gray-200 rounded-lg px-2.5 py-1.5 hover:bg-gray-50 disabled:opacity-40">
      <Download size={13} /> {label}
    </button>
  )
}
