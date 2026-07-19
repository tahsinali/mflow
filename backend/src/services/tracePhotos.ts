import type { TraceResult } from './traceAssembly'
import { isSafePhotoUrl } from './photos'

// Fetch the evidence photos referenced by a trace so they can be EMBEDDED into the PDF (pdfkit needs
// the bytes, and streamTracePdf is synchronous — so everything is pulled up front, here).
//
// Deliberately forgiving: a report must still render when a photo is missing, slow, or huge. Anything
// that fails, times out, or exceeds the size cap is simply omitted and the PDF falls back to printing
// a "photo unavailable" line. An audit report that renders without one picture beats a 500.

const FETCH_TIMEOUT_MS = 4000
const MAX_BYTES = 4 * 1024 * 1024      // 4 MB per image — phone JPEGs land well under this
const MAX_PHOTOS = 40                  // whole-report ceiling, so a huge batch can't stall the request
const ALLOWED = /^image\/(jpeg|jpg|png)$/i   // pdfkit only decodes JPEG and PNG

export type PhotoBytes = Map<string, Buffer>

/** Every inspection photo URL in the trace: lot-level qc.photos + task-level completionData. */
export function tracePhotoUrls(t: TraceResult): string[] {
  const urls: string[] = []
  for (const g of t.grain.lots) for (const p of g.inspection?.photos ?? []) urls.push(p.url)
  for (const s of t.timeline as any[]) {
    const raw = s?.completionData?.inspectionPhotos
    if (Array.isArray(raw)) for (const p of raw) {
      const u = typeof p === 'object' && p !== null ? p.url : p
      if (u) urls.push(String(u))
    }
  }
  return [...new Set(urls)].slice(0, MAX_PHOTOS)
}

async function fetchOne(url: string): Promise<Buffer | null> {
  // Re-validate the host at the point of use, not just on write: rows stored before the allowlist
  // existed (or written by any future path that skips parsePhotoUrls) must not become SSRF fodder.
  if (!isSafePhotoUrl(url)) return null
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS)
  try {
    // `redirect: 'manual'` matters — an allowlisted host that 302s to an internal address would
    // otherwise walk us straight past the check. A redirect response is simply not a photo.
    const r = await fetch(url, { signal: ctl.signal, redirect: 'manual' })
    if (!r.ok) return null
    const type = r.headers.get('content-type') ?? ''
    if (!ALLOWED.test(type.split(';')[0].trim())) return null
    const len = Number(r.headers.get('content-length') ?? 0)
    if (len > MAX_BYTES) return null
    const buf = Buffer.from(await r.arrayBuffer())
    // Re-check after download: content-length is advisory and may be absent on a chunked response.
    return buf.byteLength > MAX_BYTES ? null : buf
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Download every trace photo in parallel. Failures are dropped, never thrown. */
export async function fetchTracePhotos(t: TraceResult): Promise<PhotoBytes> {
  const urls = tracePhotoUrls(t)
  const out: PhotoBytes = new Map()
  if (!urls.length) return out
  const results = await Promise.all(urls.map(async u => [u, await fetchOne(u)] as const))
  for (const [u, buf] of results) if (buf) out.set(u, buf)
  return out
}
