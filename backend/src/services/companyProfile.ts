// Pure helpers for the Company Profile (logo handling + the editable field allowlist).

export const COMPANY_FIELDS = [
  'legalName', 'gstin', 'pan', 'billingAddress', 'shippingAddress',
  'shippingSameAsBilling', 'contactPhone', 'contactEmail',
  'website', 'cin', 'stateName', 'cityName',
] as const

const ALLOWED_LOGO_TYPES = ['image/png', 'image/jpeg']
const MAX_LOGO_BYTES = 500 * 1024   // 500 KB original image

export type ParsedLogo = { contentType: string; data: string }
export type LogoParseResult =
  | { ok: true; logo: ParsedLogo }
  | { ok: false; error: 'logo_type' | 'logo_format' | 'logo_too_large' }

// Parse a data URL ("data:image/png;base64,AAAA…") into { contentType, data }, enforcing
// an allowed image type and a max decoded size. base64 length → bytes = len * 3/4 (ignoring '=').
export function parseLogoDataUrl(dataUrl: string): LogoParseResult {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl)
  if (!m) return { ok: false, error: 'logo_format' }
  const contentType = m[1].toLowerCase()
  const base64 = m[2]
  if (!ALLOWED_LOGO_TYPES.includes(contentType)) return { ok: false, error: 'logo_type' }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const bytes = Math.floor((base64.length * 3) / 4) - padding
  if (bytes > MAX_LOGO_BYTES) return { ok: false, error: 'logo_too_large' }
  return { ok: true, logo: { contentType, data: base64 } }
}

// Pick only the editable scalar company fields from a request body (explicit allowlist).
export function pickCompanyFields(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of COMPANY_FIELDS) {
    if (k in body) out[k] = k === 'shippingSameAsBilling' ? Boolean(body[k]) : body[k]
  }
  return out
}
