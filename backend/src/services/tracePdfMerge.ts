import { PDFDocument } from 'pdf-lib'
import { isSafePhotoUrl } from './photos'
import type { LabTestRef } from './externalLabTests'

// Append independent lab certificates to the end of a generated traceability report, so the customer
// receives ONE file containing everything — the batch record and the labs' own documents, unedited.
// A link would have been cheaper, but it puts the evidence one click and one expiry away from the
// person reading the report.
//
// pdfkit cannot embed another PDF, so the trace is rendered to a buffer first and the certificates are
// appended here with pdf-lib.

const FETCH_TIMEOUT_MS = 8000
const MAX_REPORT_BYTES = 25 * 1024 * 1024   // matches the storage.rules cap for lab-reports/
const MAX_REPORTS = 6                       // report-count ceiling; the rest are listed, not appended
const MAX_DOCS = 12                         // total document (file) ceiling across all reports

export interface MergeOutcome {
  bytes: Buffer
  appended: LabTestRef[]
  /** Reports that could not be appended — listed on the report so their absence is never silent. */
  failed: { ref: LabTestRef; reason: string }[]
}

async function fetchPdf(url: string): Promise<Buffer | null> {
  if (!isSafePhotoUrl(url)) return null        // same host allowlist as photos — no SSRF via a lab URL
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS)
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: 'manual' })
    if (!r.ok) return null
    const type = (r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (type !== 'application/pdf') return null
    const buf = Buffer.from(await r.arrayBuffer())
    return buf.byteLength > MAX_REPORT_BYTES ? null : buf
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Returns the trace bytes with every fetchable certificate appended. On any failure the ORIGINAL
 * trace is returned intact — a lab report that won't load must never cost the customer the batch
 * record itself.
 */
export async function appendLabReports(traceBytes: Buffer, reports: LabTestRef[]): Promise<MergeOutcome> {
  const wanted = reports.slice(0, MAX_REPORTS)
  const overflow = reports.slice(MAX_REPORTS)
  if (!wanted.length) {
    return { bytes: traceBytes, appended: [], failed: overflow.map(ref => ({ ref, reason: 'too many reports' })) }
  }

  const appended: LabTestRef[] = []
  const failed: { ref: LabTestRef; reason: string }[] = overflow.map(ref => ({ ref, reason: 'too many reports' }))
  try {
    const out = await PDFDocument.load(traceBytes)
    let docCount = 0   // total files appended across all reports — bounded by MAX_DOCS
    for (const ref of wanted) {
      // A report may carry several documents (certificate + annexes). Append each; the report counts
      // as appended if at least one of its files lands — a lost annex shouldn't drop the whole report.
      const files = ref.files?.length ? ref.files : ref.fileUrl ? [{ url: ref.fileUrl, name: ref.fileName }] : []
      let anyOk = false
      for (const f of files) {
        if (docCount >= MAX_DOCS) break
        const buf = await fetchPdf(f.url)
        if (!buf) continue
        try {
          const src = await PDFDocument.load(buf, { ignoreEncryption: true })
          const pages = await out.copyPages(src, src.getPageIndices())
          pages.forEach(p => out.addPage(p))
          anyOk = true
          docCount++
        } catch {
          // Encrypted, corrupt, or not really a PDF — skip this file, keep the rest.
        }
      }
      if (anyOk) appended.push(ref)
      else failed.push({ ref, reason: files.length ? 'could not be retrieved' : 'no document' })
    }
    if (!appended.length) return { bytes: traceBytes, appended: [], failed }
    return { bytes: Buffer.from(await out.save()), appended, failed }
  } catch {
    return { bytes: traceBytes, appended: [], failed: reports.map(ref => ({ ref, reason: 'merge failed' })) }
  }
}
