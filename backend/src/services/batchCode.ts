// Batch-code generation. Codes are SUGGESTED (auto) but always EDITABLE by the packer.
//
// Formats are per-client/brand:
//  - NOICE / Rainier Foods:  RF + B + DD + ML + YY + SKU   (e.g. 27 Jun 2026, SKU 01 -> RFB27F2601).
//    Date basis = PACKING date (blank default, may be future-dated); code = 2-digit per-SKU code.
//  - Mill Story (own brand; used for FirstClub, Blinkit Gourmet, MillStory DTC):  PC + MD + Y
//    (e.g. Ragi milled 10 Mar 2026 -> RGI10C6). Date basis = MILLING date; PC = 3-letter product code
//    (pack-size-agnostic, from MILL_STORY_PRODUCT_CODES); MD = day(2) + month-letter; Y = last digit of
//    the year. Spec: docs "Mill Story Batch Code Format" (verified 2026-07-07).
//
// Month letter table (shared): Jan A, Feb B, Mar C, Apr D, May E, Jun F, Jul G, Aug H, Sep I, Oct J,
// Nov K, Dec L.

const MONTH_LETTERS = 'ABCDEFGHIJKL'
const pad2 = (n: number) => String(n).padStart(2, '0')

export interface BatchDate { year: number; month: number; day: number } // month 1-12, day 1-31

// Month (1-12) -> letter. Returns '' for out-of-range.
export function monthLetter(month1to12: number): string {
  return month1to12 >= 1 && month1to12 <= 12 ? MONTH_LETTERS[month1to12 - 1] : ''
}

// Parse a calendar date from an ISO 'YYYY-MM-DD' (or fuller ISO) string, as a plain date (no timezone
// math — the packing date is a calendar day the packer picked, not an instant).
export function parseBatchDate(iso?: string | null): BatchDate | null {
  if (!iso) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso))
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
}

// NOICE / Rainier Foods: RF + B + DD + ML + YY + SKU
export function noiceBatchCode(d: BatchDate, skuCode: string): string {
  return `RFB${pad2(d.day)}${monthLetter(d.month)}${pad2(d.year % 100)}${skuCode}`
}

// Mill Story: PC + MD + Y  (product code + day(2)+month-letter milling date + last-digit year).
export function millStoryBatchCode(d: BatchDate, productCode: string): string {
  return `${productCode}${pad2(d.day)}${monthLetter(d.month)}${d.year % 10}`
}

// Approved 3-letter Mill Story product codes (verified from the "Mill Story Batch Code Format" doc).
// Keyed by lowercased product name. Pack-size-agnostic — one code per product.
export const MILL_STORY_PRODUCT_CODES: Record<string, string> = {
  // Keyed by grain variety (resolved first) AND common product names — the batch-suggestion route tries
  // grainVariety, then product. 'jowar'/'khapli' are the variety keys; 'khapli' fixes the old 'khapali' typo.
  'sabudana': 'SBD', 'jowar': 'JWR', 'jowar flour': 'JWR', 'sharbati': 'SHB', 'whole wheat kesar': 'WWK',
  'ragi': 'RGI', '2x protein atta': '2XP', 'sattu': 'STU', 'chocolate buckwheat pancake': 'CBP',
  'khapli': 'KHP', 'vanilla multigrain pancake': 'VMP', 'rajgira': 'RJR', 'banana millet pancake': 'BMP',
  'multigrain': 'MGN', 'besan': 'BSN', 'low gi multigrain': 'LGI', 'makhana': 'MKH',
  'sprouted ragi': 'SRG', 'turmeric powder': 'TUP', 'sprouted moong chilla mix': 'SMC', 'cumin powder': 'CUP',
  // Variety-slug aliases so grainVariety resolves for composite products whose slug != the product name.
  '2xproteinatta': '2XP', 'sp_moong_chilla': 'SMC', 'mp-wheat': 'MPW', 'whole wheat mp atta': 'MPW',
  'thalipeeth mix': 'THP', 'coriander powder': 'COP', 'singhara atta': 'SGR', 'kashmiri chilli powder': 'KCP',
  'kuttu atta': 'KTU', 'guntur chilli powder': 'GCP', 'lokwan atta': 'LKW', 'garam masala': 'GMM',
  'maize atta': 'MZE',
}

// Resolve a product name to its Mill Story 3-letter code (case/space-insensitive). null if unmapped.
export function millStoryProductCode(productName?: string | null): string | null {
  if (!productName) return null
  return MILL_STORY_PRODUCT_CODES[productName.trim().toLowerCase().replace(/\s+/g, ' ')] ?? null
}

// Which client format to use + the per-client code. NOICE: 2-digit SKU code (packing date). Mill Story:
// 3-letter product code (milling date).
export type BatchFormat =
  | { kind: 'noice'; skuCode: string }
  | { kind: 'millstory'; productCode: string }

// Suggest a batch code for the given (format, date). The date basis differs by format (NOICE=packing,
// Mill Story=milling) — the caller passes the right date. Returns null when the date is missing or a
// per-format code is absent — the caller then keeps the code manually editable and prompts for the date.
export function suggestBatchCode(fmt: BatchFormat, date: BatchDate | null): string | null {
  if (!date) return null
  if (fmt.kind === 'noice') return fmt.skuCode ? noiceBatchCode(date, fmt.skuCode) : null
  if (fmt.kind === 'millstory') return fmt.productCode ? millStoryBatchCode(date, fmt.productCode) : null
  return null
}
