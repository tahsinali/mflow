# GRN xlsx ingestion (one client) — build note

**Branch:** `feat/grn-xlsx-ingest` · provisioned 2026-07-31 · build in THIS worktree, not `~/code/mflow`.

## Goal
Extend the email→GRN ingestion so one client's **Excel** GRN is parsed into the existing
`ParsedGrn` shape and flows through the unchanged `resolveGrnToPo`/`commitGrn` path.
Gate to this client only — everyone else stays PDF-only. The client also sends a **zip**; the
xlsx is a **separate top-level attachment**, so the zip is ignored (no unzip dependency needed).

## Decisions (settled — do not re-litigate)
- **Source:** parse the xlsx directly (mapped columns, not LLM). Ignore the zip and any PDF for this client.
- **Scope:** gate on this client's inbound sender only.
- **Library:** `exceljs` (NOT SheetJS `xlsx` — avoids its CDN/advisory baggage). Simple sheet read.

## Sample
`~/Downloads/Consolidated-GRN-Report.xlsx` — sheet **"Combined GRN"**, headers in row 1, data rows 2+.

| Col | Header | Example |
|-----|--------|---------|
| A | Item Code | `10223805` |
| B | po_number | `41693910005202` |
| C | Product UPC | `8908026610116` |
| D | Product Description | Mill Story Whole Wheat Sharbati Atta(Pouch) (1 KG) |
| E–H | MRP / Tax / Landing Rate PO / Landing Rate GRN | 96 / 3.43 / 72 / 72 |
| I | Quantity - PO | 15 |
| J | Quantity - GRN | 15 |
| K | Fill rate (%) | 100 |
| L | Total GRN Amount | 1080 |
| M | GMV Loss | 0 |

## Column → `ParsedGrn` mapping (verified against downstream code)
Target shapes (`backend/src/services/grnParse.ts`):
```ts
interface ParsedGrnLine { clientSku: string; batchCode?: string|null; receivedQty: number; damagedQty?: number|null; rejectedQty?: number|null }
interface ParsedGrn { poNumber?: string|null; client: { name: string|null; gstin: string|null }; lines: ParsedGrnLine[] }
```
- `poNumber` ← col B `po_number`. (Matched case-insensitively + trimmed in `grnMatch.ts:22,38`.)
- `clientSku` ← **col A `Item Code`** (e.g. `10223805`). **NOT the UPC.**
  - Reconcile matches this string-for-string against the dispatched **Challan** line's `clientSku`
    (`grnReconcile.ts:70`): exact `===`, **case-SENSITIVE, NOT trimmed**. No `ClientSkuMapping`
    lookup, no barcode field exists anywhere in the flow. Preserve the value exactly
    (`String(cell)`, no upper/trim) — mirror `grnParse.ts:19`.
- `receivedQty` ← col J `Quantity - GRN` (units; verified: L = LandingRate×Qty, so Qty is units).
- `batchCode` ← none in sheet → `null` (`matchBy==='sku'` path tolerates missing batch — `grnReconcile.ts:71`).
- `damagedQty` / `rejectedQty` ← none in sheet → `null`.
- `client.name` / `client.gstin` ← **not in sheet → leave `null`.** Safe: a `poNumber` that matches
  exactly one dispatch resolves to `'matched'` even with both client fields null
  (`grnMatch.ts:34-53`; gstin/name only narrow when >1 PO collides).

## Where to touch
1. `backend/src/services/resendInbound.ts` — attachment selector currently PDF-only
   (`fetchInboundPdfBase64`, ~L88-99: `contentType includes 'pdf' || filename endsWith '.pdf'`).
   Add xlsx selection (`contentType` spreadsheet types OR filename `.xlsx`/`.xls`).
2. New `backend/src/services/grnParseXlsx.ts` — `parseGrnXlsx(buffer): Promise<ParsedGrn>` using
   `exceljs`. Header-name driven (find columns by header text, don't hard-code letters — headers
   may reorder). Skip blank rows; coerce numerics.
3. `backend/src/services/inboundGrn.ts` — orchestrator (`processInboundGrn`, ~L88). For this
   client's sender, prefer the xlsx attachment → `parseGrnXlsx`; otherwise existing PDF path.
   Keep the rest (`resolveGrnToPo`/`commitGrn`/notify) untouched.
4. Tests against the real sample (mirror the existing grnParse tests).

## BUILT 2026-07-31 (branch `feat/grn-xlsx-ingest`, NOT merged/deployed)
- `services/grnParseXlsx.ts` — `parseGrnXlsx(base64)`, header-name-driven (locates Item Code / po_number
  / Quantity - GRN by header text, tolerates reorder + whitespace), reuses `normalizeParsedGrn`. Verified
  against the real `Consolidated-GRN-Report.xlsx` (3 lines, correct Item Codes + GRN qtys).
- `resendInbound.ts` — refactored a shared `fetchInboundAttachmentBase64`; added `fetchInboundXlsxBase64`
  (spreadsheet MIME or `.xlsx`/`.xls`). Zip ignored.
- `inboundGrn.ts` — gate on `settings.inboundGrn.xlsxSenders` (deny-by-default subset of `allowedSenders`,
  same match form). For that sender: fetch xlsx → `parseGrnXlsx`, **fall back to the PDF/Claude path if no
  xlsx present**. Everyone else unchanged. `parseConfident`/`decideInboundGrn` gained a `requireClient`
  flag (default true); the xlsx path passes false, so a clean PO match auto-commits even though the sheet
  carries no client name/GSTIN. Rationale: the exact PO match already scopes to a real dispatch, and any
  SKU mismatch surfaces LOUDLY as a `not_received` reconciliation discrepancy — nothing files silently wrong.
- `models/Organization.ts` — `settings.inboundGrn.xlsxSenders: [String]`.
- `routes/admin.ts` — read + write `xlsxSenders`; rejects `xlsx_sender_not_allowlisted` if not ⊆ allowlist.
- `SystemAdminPage.tsx` — per-sender **Excel** checkbox on the allowlist rows (removing a sender clears its
  xlsx flag). Configure the client's sender there once its address is known.
- Tests: 6 parser + 3 orchestrator (xlsx auto-commit / PDF fallback / non-xlsx sender untouched) + 2 admin
  guard. Full backend suite 1199 pass; the 4 fails are the documented pre-existing time-sensitive ones
  (throughput IST-rollover, ws2 challan, computeJobFillKg) — untouched by this change.

## ADDED 2026-07-31 — right-file selection among multiple attachments
GRN emails carry several attachments (GRN + tax invoice + zip + images). The type filter already
excludes wrong *types* (zip/images can't be picked). To disambiguate multiple files of the *same*
type, added a filename rule that applies to BOTH pdf and xlsx paths:
- New pure exported `pickGrnAttachment(atts, match)` in `resendInbound.ts` — among type-matches,
  prefer a filename containing `"grn"` (case-insensitive substring); fall back to the first type
  match when none is grn-named (preserves prior behaviour for existing senders). `fetchInboundPdf/
  XlsxBase64` now go through it.
- Rationale (Tahsin, observed): the real GRN file always has "grn" in its name and no sibling
  attachment does — true for both the pdf and xlsx clients.
- Tests: +6 in `test-resend-inbound.ts` (prefer-grn among PDFs, case-insensitive substring, xlsx
  path, fallback-to-first, skips rows w/o downloadUrl, null when no type match). Suite 20 pass; tsc clean.

## ADDED 2026-07-31 — no silent failures (email on unexpected error)
Every graceful handoff already emailed ops (sender-not-allowed, no-attachment, no_po, ambiguous,
low-confidence, commit-race, success; duplicate stays quiet by design). The one silent hole was a
**thrown exception** (corrupt/unreadable attachment, Claude/Resend/DB error): it only hit
`console.error` → webhook 500 → Resend retried a few times → then dropped, with nobody told.
- `inboundGrn.ts` `processInboundGrn` — wrapped the whole post-org pipeline (fetch→parse→resolve→
  commit) in try/catch. On throw: log details server-side, send ONE non-technical actionable email
  ("could not be processed — please file it manually"), return graceful `{status:'error',
  reason:'exception'}` so the webhook acks 200 and Resend does NOT retry-storm the same failing msg.
  Failure-notify is itself best-effort (`.catch`) so a mail hiccup can't mask the original error.
- **Tradeoff (intentional):** a genuinely *transient* error (e.g. Claude 529) no longer auto-retries
  — ops gets the email and uploads manually, consistent with every other non-committable path. Given
  the low daily GRN-email volume this beats retry-storm/dedup complexity (YAGNI).
- Pre-org infra throws (DB error in `resolveInboundOrg`, before we know an org/recipients) still fall
  through to the webhook's existing 500→retry+`console.error` — no recipient exists to email there.
- Tests: +1 in `test-inbound-grn.ts` (parse throws → spy asserts the failure email fires to
  poNotifyEmails + outcome is graceful `error/exception`, no GrnReceipt written). Suite 15 pass; tsc clean.

## Open items to confirm before ENABLING in prod (config/ops, no code)
- **Item Code ↔ Challan clientSku:** confirm THIS client's uploaded PO stores `10223805`-style
  Item Codes as `clientSku` on the challan. If the PO uses a different code, the exact-match
  reconcile will silently fail to match lines. Check a real dispatch for this client.
- **Short/damaged receipt:** the sample is 100% fill on every row (Qty-PO == Qty-GRN). We have
  NOT seen how this client encodes a shortfall/damage. `receivedQty = Quantity - GRN` is correct
  regardless, but decide whether `Quantity-PO − Quantity-GRN` (or `GMV Loss`/`Fill rate`) should
  feed `rejectedQty`. Confirm with a real short GRN before adding that path.
- **Sender identity:** get the exact inbound sender address/domain to gate on (matches the
  `settings.inboundGrn` allowlist mechanism the PDF path already uses).
