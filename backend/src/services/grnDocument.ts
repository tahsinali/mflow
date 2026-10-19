import GrnDocument from '../models/GrnDocument'
import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import { normInvoiceNo, type ParsedGrn, type ParsedGrnLine } from './grnParse'
import { lineValue } from './grnReconcile'

// Files a parsed GRN into the B2B Billing source of truth (spec 2026-10-08-b2b-billing-grn-source-of-truth.md).
// Runs for EVERY readable GRN — a missing PO or dispatch never blocks it. Separate from commitGrn (GrnReceipt),
// which still decides whether the GRN also attaches to a PO for reconciliation / AR / closeout.

const GSTIN_RE = /^[0-9]{2}[A-Z0-9]{13}$/
export const normGstin = (s: string | null | undefined): string | null => {
  const g = String(s ?? '').toUpperCase().replace(/\s+/g, '')
  return GSTIN_RE.test(g) ? g : null
}

export interface PoPrice { unitPrice: number; gstRate: number }

// The PO's own per-SKU price, used ONLY when the GRN printed no rate (spec D1 says GRN and PO prices agree to
// the paisa, so this is a fallback for a sheet without a rate column, never an override).
export async function poPriceTable(orgId: string, poNumber: string | null | undefined): Promise<Map<string, PoPrice>> {
  const m = new Map<string, PoPrice>()
  if (!poNumber) return m
  const drafts = await PoDraft.find({ orgId, 'sourcePos.poNumber': poNumber }).select('sourcePos').lean() as any[]
  for (const d of drafts) for (const sp of d.sourcePos ?? []) {
    if (sp.poNumber !== poNumber) continue
    for (const l of sp.lines ?? []) {
      if (l.unitPrice == null || m.has(l.clientSku)) continue
      m.set(l.clientSku, { unitPrice: Number(l.unitPrice), gstRate: Number(l.gstRate ?? 0) })
    }
  }
  return m
}

const r2 = (n: number) => Math.round(n * 100) / 100

// Pure: parsed lines → stored billing lines, GST-inclusive. The value is the GRN's own printed line total when it
// has one (the GRN is the source of truth, to the paisa), else qty × ex-GST rate × (1 + GST%). When both exist and
// disagree by more than ₹1 the line is marked — the GRN is computer-generated, so a gap means WE misread a digit —
// and still counts. No total, no rate on the GRN and none on the PO ⇒ stored unpriced (value null) — unless 0 units were received (₹0).
export function buildDocLines(lines: ParsedGrnLine[], poPrices: Map<string, PoPrice> = new Map()) {
  return lines.map(l => {
    let unitRate = l.unitRate ?? null, gstRate = l.gstRate ?? null
    const lineAmount = l.lineAmount ?? null
    let priceSource: 'grn' | 'po' | null = unitRate != null || lineAmount != null ? 'grn' : null
    if (unitRate == null && lineAmount == null) {
      const p = poPrices.get(l.clientSku)
      if (p) { unitRate = p.unitPrice; gstRate = gstRate ?? p.gstRate; priceSource = 'po' }
    }
    const computed = unitRate != null ? lineValue(Number(l.receivedQty) || 0, unitRate, gstRate ?? 0, 'inter') : null
    // Nothing received ⇒ ₹0, priced or not (a 0-unit line is never 'unpriced').
    const value = lineAmount ?? computed ?? (!(Number(l.receivedQty) > 0) ? 0 : null)
    return {
      clientSku: l.clientSku,
      invoiceNo: l.invoiceNo ?? null, invoiceKey: normInvoiceNo(l.invoiceNo) || null, invoiceDate: l.invoiceDate ?? null,
      qty: Number(l.receivedQty) || 0, unitRate, gstRate, priceSource, lineAmount, value,
      amountMismatch: computed != null && lineAmount != null && Math.abs(r2(computed - lineAmount)) > 1,
    }
  })
}

// A GrnParseCache row in ParsedGrn shape (billing fields included) — what commit paths file, never the request body.
export const parsedFromCache = (c: any): ParsedGrn => ({
  poNumber: c.parsedPoNumber ?? null, invoiceNos: c.parsedInvoiceNos ?? [],
  client: { name: c.parsedClient?.name ?? null, gstin: c.parsedClient?.gstin ?? null },
  lines: c.parsedLines ?? [], grnNumber: c.grnNumber ?? null, grnDate: c.grnDate ?? null,
})

export interface FileGrnDocInput {
  orgId: string
  parsed: ParsedGrn
  fileHash: string
  fileUrl?: string | null
  source: 'upload' | 'inbound_email' | 'backfill'
  sourceEmailId?: string | null
  uploadedBy: string
  uploadedByName?: string | null
  uploadedAt?: Date
  poNumber?: string | null          // canonical MFlow PO, when the GRN matched one
  fallbackGstin?: string | null     // the matched PO's client — used only when the GRN itself shows no GSTIN
  fallbackClientName?: string | null
  fallbackPrices?: Map<string, PoPrice>   // backfill only: dispatch prices for SKUs the PO itself has no price for
}

export type FileGrnDocResult = { ok: true; id: string } | { ok: false; error: 'duplicate' | 'no_client' | 'no_lines' }

export async function fileGrnDocument(i: FileGrnDocInput): Promise<FileGrnDocResult> {
  const clientGstin = normGstin(i.parsed.client?.gstin) ?? normGstin(i.fallbackGstin)
  if (!clientGstin) return { ok: false, error: 'no_client' }
  if (!i.parsed.lines?.length) return { ok: false, error: 'no_lines' }
  // Dedup: the same bytes, or the same printed GRN number for the same client (a re-forward re-encodes the PDF;
  // a client may send the same GRN as PDF and Excel).
  if (await GrnDocument.exists({ orgId: i.orgId, fileHash: i.fileHash })) return { ok: false, error: 'duplicate' }
  const grnNumber = i.parsed.grnNumber?.trim() || null
  if (grnNumber && await GrnDocument.exists({ orgId: i.orgId, clientGstin, grnNumber })) return { ok: false, error: 'duplicate' }

  const poNumber = i.poNumber ?? null
  const prices = await poPriceTable(i.orgId, poNumber)
  for (const [sku, p] of i.fallbackPrices ?? []) if (!prices.has(sku)) prices.set(sku, p)
  const lines = buildDocLines(i.parsed.lines, prices)
  const ch = poNumber ? await Challan.findOne({ orgId: i.orgId, poNumbers: poNumber }).select('isTest').lean() as any : null
  try {
    const doc = await GrnDocument.create({
      orgId: i.orgId, fileHash: i.fileHash, fileUrl: i.fileUrl ?? null,
      source: i.source, sourceEmailId: i.sourceEmailId ?? null,
      uploadedAt: i.uploadedAt ?? new Date(), uploadedBy: i.uploadedBy, uploadedByName: i.uploadedByName ?? null,
      clientGstin, clientName: i.parsed.client?.name ?? i.fallbackClientName ?? null,
      grnNumber, grnDate: i.parsed.grnDate ?? null,
      parsedPoNumber: i.parsed.poNumber ?? null, poNumber,
      lines, isTest: !!ch?.isTest,
    })
    return { ok: true, id: String(doc._id) }
  } catch (e: any) {
    if (e?.code === 11000) return { ok: false, error: 'duplicate' }   // lost a race on fileHash
    throw e
  }
}
