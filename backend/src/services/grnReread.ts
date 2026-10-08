import { pdfHash } from './poDedup'
import { parseGrnPdf, type ParsedGrn } from './grnParse'
import { parseGrnXlsx } from './grnParseXlsx'
import { fetchInboundPdfBase64, fetchInboundXlsxBase64 } from './resendInbound'

// Re-read a filed GRN upload from its source bytes, for backfills. Bytes come from the stored fileUrl (manual
// uploads) or, for inbound-email GRNs (no stored file), are re-fetched from Resend by sourceEmailId. The bytes
// must hash to the upload's fileHash, or nothing is returned — we never take numbers from a different document.
// PDF re-reads call the Claude API (cost).
export async function rereadGrnUpload(g: { fileUrl?: string | null; sourceEmailId?: string | null; fileHash: string }): Promise<ParsedGrn | 'no_source' | 'hash_mismatch'> {
  let base64: string | null = null
  let isXlsx = false
  if (g.fileUrl) {
    const resp = await fetch(g.fileUrl)
    if (!resp.ok) return 'no_source'
    base64 = Buffer.from(await resp.arrayBuffer()).toString('base64')
    isXlsx = /\.(xlsx|xls)(\?|%3F|$)/i.test(g.fileUrl)
  } else if (g.sourceEmailId && process.env.RESEND_API_KEY) {
    const x = await fetchInboundXlsxBase64(g.sourceEmailId, process.env.RESEND_API_KEY)
    if (x && pdfHash(x.base64) === g.fileHash) { base64 = x.base64; isXlsx = true }
    else {
      const p = await fetchInboundPdfBase64(g.sourceEmailId, process.env.RESEND_API_KEY)
      base64 = p?.base64 ?? null
    }
  }
  if (!base64) return 'no_source'
  if (pdfHash(base64) !== g.fileHash) return 'hash_mismatch'
  return isXlsx ? parseGrnXlsx(base64) : parseGrnPdf(base64)
}
