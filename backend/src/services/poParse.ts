import Anthropic from '@anthropic-ai/sdk'
import { joinSkuCell } from './poSkuWrap'

export interface ParsedPoLine { clientSku: string; description: string; qty: number; hsn?: string | null; unitPrice?: number | null; gstRate?: number | null
  // The line's printed NET amount (qty × unit price, ex-tax), read verbatim from the PO — used only to
  // cross-check unitPrice, never to feed price directly. null when the PO doesn't print a line total.
  lineTotal?: number | null
  // Set by flagUnverifiedPrices: true when qty × unitPrice disagrees with the printed lineTotal beyond
  // tolerance → the unitPrice is suspect (likely a wrong-column read) and must not be auto-trusted.
  priceUnverified?: boolean
  // Set by services/poPriceGst when the read price was GST-inclusive and unitPrice now holds the ex-tax one.
  gstInclusiveRead?: number | null }

// Cross-check each line's unitPrice against the PO's printed line total. A wrong-column read — the classic
// failure where the LLM grabs an MRP/"List Price" instead of the trade rate — makes qty × unitPrice
// disagree with the printed net amount by a wide margin, so a mismatch is a strong "verify this" signal.
// We can only reconcile lines where BOTH a unit price and a printed total were read; a line missing either
// is left unflagged (unverifiable, not assumed-wrong). Tolerance absorbs rounding + small line discounts;
// a wrong column is off by far more than 2%.
export const PRICE_RECONCILE_TOLERANCE = 0.02
export function flagUnverifiedPrices(lines: ParsedPoLine[]): ParsedPoLine[] {
  return lines.map(l => {
    const total = l.lineTotal
    if (l.unitPrice != null && total != null && total > 0 && l.qty > 0) {
      const expected = l.qty * l.unitPrice
      const tolerance = Math.max(1, PRICE_RECONCILE_TOLERANCE * total)
      const exVerified = Math.abs(expected - total) <= tolerance
      // Some client templates print the line "Amount" column GST-inclusive despite unitPrice reading
      // as the ex-tax trade rate (the printed total is the only figure on the page — Claude can't split
      // it itself). That's a legitimate template variant, not a wrong-column read, so also accept a
      // line whose total reconciles once its own gstRate is applied — a genuine wrong-column figure
      // (e.g. an MRP) misses by far more than a single-digit tax rate, so this doesn't weaken the guard.
      const gstVerified = !exVerified && l.gstRate != null && l.gstRate > 0
        && Math.abs(expected * (1 + l.gstRate / 100) - total) <= tolerance
      // The reverse variant: unitPrice read off a GST-INCLUSIVE "Landing Rate" column while the printed
      // total is ex-tax (Hyperpure). Store the ex-tax price — that is what the invoice adds GST to, and
      // reading one column on one PO and the other on the next made every re-forward look like a revision.
      if (!exVerified && !gstVerified && l.gstRate != null && l.gstRate > 0
        && Math.abs(expected / (1 + l.gstRate / 100) - total) <= tolerance) {
        return { ...l, unitPrice: Math.round(l.unitPrice / (1 + l.gstRate / 100) * 100) / 100, priceUnverified: false }
      }
      return { ...l, priceUnverified: !exVerified && !gstVerified }
    }
    return { ...l, priceUnverified: false }
  })
}
export interface ParsedPo {
  poNumber: string
  clientName: string   // the BUYER (FirstClub / NOICE), not the vendor (MillStory/Rainier)
  clientGstin: string
  // The PO's delivery/dispatch date, ISO 'YYYY-MM-DD' or null. NOT trusted directly for scheduling —
  // some clients (FirstClub) routinely print this the same as the PO release date, not a real
  // delivery commitment. Used as the review pre-fill suggestion, and as the inbound-automation
  // fallback when the PO carries no expiry date at all.
  dispatchDate: string | null
  // The PO's own validity/expiry date ("valid until", "PO expiry"), ISO 'YYYY-MM-DD' or null — a
  // separate printed field from dispatchDate, when the document shows one. Preferred over
  // dispatchDate for scheduling (services/poDates.ts dueDateFromParsed): one day before this date,
  // not dispatchDate itself.
  expiryDate: string | null
  // The date the PO was raised/issued, as PRINTED on the PO ("PO Date", "Order Date", "PO Created On"),
  // ISO 'YYYY-MM-DD' or null. The base of a client's "dispatch N days after PO date" rule
  // (services/clientPoDates) — read from the PDF because MFlow's own created date can lag (buffering).
  poDate?: string | null
  // Where the buyer wants the goods delivered — the "Ship To" / "Delivery Address" / warehouse block,
  // multi-line, or null when the PO prints none. NOT the buyer's billing/registered address. Printed as
  // the ship-to on the invoice raised against this PO; a NOICE run's member POs each carry their own.
  deliveryAddress?: string | null
  // The buyer's billing / registered address — the "Bill To" / "Billing Address" / buyer block printed beside
  // their GSTIN, multi-line, or null when the PO prints none. NOT the ship-to and NOT the vendor's (our)
  // address. Printed as the buyer address on the invoice raised against this PO.
  billingAddress?: string | null
  lines: ParsedPoLine[]
}

// Parse a purchase-order PDF into structured fields by handing the PDF straight to Claude
// (native PDF support → tolerant of differing layouts, column names, dates, and garbled text).
export async function parsePoPdf(base64Pdf: string): Promise<ParsedPo> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })

  const instruction = `Extract this purchase order. Return ONLY a JSON object, no prose:
{"poNumber": string,
 "clientName": string,        // the BUYER's brand/company (e.g. FirstClub, NOICE/Moksh) — NOT the vendor MillStory / Rainier Foods
 "clientGstin": string,       // the BUYER's GSTIN
 "dispatchDate": string|null, // the delivery / dispatch / "deliver by" date as ISO 'YYYY-MM-DD'; null if no such date is present
 "expiryDate": string|null,   // the PO's own "PO Expiry Date" / "Valid Until" / "PO Validity" date as ISO 'YYYY-MM-DD' — a date the PO document prints for itself, separate from the delivery date; null if no such date is shown
 "poDate": string|null,       // the date the PO was raised / issued ("PO Date", "Order Date", "PO Created On") as ISO 'YYYY-MM-DD'; null if not shown
 "deliveryAddress": string|null, // the "Ship To" / "Deliver To" / "Delivery Address" / warehouse address the goods must be delivered to, verbatim, with line breaks as \\n; NOT the buyer's billing/registered address and NOT the vendor's address; null if no delivery address is shown
 "billingAddress": string|null,  // the BUYER's "Bill To" / "Billing Address" / registered address printed with the buyer's name and GSTIN, verbatim, with line breaks as \\n — the company name line itself is NOT part of it; NOT the ship-to/delivery address and NOT the vendor's (supplier's) address; null if the PO shows no buyer billing address
 "lines": [{"clientSku": string,      // the COMPLETE code in the "SKU Code" or "Item Code" column. The column is narrow, so a long code often WRAPS: "SKU26401121" with "13" printed under it in the same cell is ONE code, SKU2640112113. Never drop the wrapped digits, and never take them for the HSN or quantity
            "skuCellLines": string[], // that same SKU cell exactly as printed, one entry per printed line, top to bottom — e.g. ["SKU26401121","13"], or ["SKU252911252"] when it fits on one line
            "description": string,    // item description, verbatim
            "qty": number,            // integer order quantity (units)
            "unitPrice": number|null, // per-UNIT TRADE price the buyer actually pays us (the "Unit Price"/"Unit Cost"/"Rate"/"Basic Rate" column), exclusive of tax if both shown — when a PO prints both a basic/unit cost and a GST-INCLUSIVE "Landing Rate"/"Landed Cost" (Hyperpure does: 68.57 basic vs 72.00 landing at 5%), take the basic cost, never the landing rate; null if absent. NOT the line total. NEVER take a printed "MRP"/"Retail Price"/"List Price" column — those are consumer prices, not what the buyer pays; if a line shows ONLY an MRP and no trade rate, return null.
            "hsn": string|null,
            "gstRate": number|null,   // the line's GST rate as a percent (e.g. 5, 12, 18) — sum of CGST%+SGST%, or the IGST%; null if absent
            "lineTotal": number|null}]} // the line's printed NET/taxable amount for the WHOLE line (i.e. qty × unit rate), EXCLUSIVE of tax; read the printed figure verbatim, do NOT compute or infer it; null if the PO shows no per-line amount. This is used only to sanity-check unitPrice.
Extract ONLY the delivery/dispatch date into dispatchDate (ISO 'YYYY-MM-DD'); do not put the PO/order date there, and use null if none is shown. Put the date the PO itself was raised/issued ("PO Date", "Order Date", "PO Created On") into poDate (ISO 'YYYY-MM-DD'); null if not shown; never an invoice date. Separately, extract the PO's own expiry/validity date (a date the PO document prints for how long the order itself is valid — distinct from the delivery date) into expiryDate; null if no such date is shown. Extract unitPrice and lineTotal as plain numbers (strip currency symbols/commas). Extract gstRate as the total GST percent for the line (CGST%+SGST% or IGST%); ignore tax *amounts*.`

  const resp = await client.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 8192,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Pdf } },
        { type: 'text', text: instruction },
      ],
    }],
  })

  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  const parsed = JSON.parse(json) as ParsedPo
  parsed.dispatchDate = typeof parsed.dispatchDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dispatchDate)
    ? parsed.dispatchDate : null
  parsed.expiryDate = typeof parsed.expiryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.expiryDate)
    ? parsed.expiryDate : null
  parsed.poDate = typeof parsed.poDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.poDate)
    ? parsed.poDate : null
  parsed.deliveryAddress = typeof parsed.deliveryAddress === 'string' && parsed.deliveryAddress.trim()
    ? parsed.deliveryAddress.trim() : null
  parsed.billingAddress = typeof parsed.billingAddress === 'string' && parsed.billingAddress.trim()
    ? parsed.billingAddress.trim() : null
  parsed.lines = flagUnverifiedPrices((parsed.lines ?? [])
    .filter(l => l && l.clientSku && Number.isFinite(l.qty))
    .map(({ skuCellLines, ...l }: ParsedPoLine & { skuCellLines?: unknown }) => ({ ...l,
      clientSku: joinSkuCell(l.clientSku, skuCellLines),
      unitPrice: Number.isFinite(l.unitPrice as number) && (l.unitPrice as number) >= 0 ? Number(l.unitPrice) : null,
      gstRate: Number.isFinite(l.gstRate as number) && (l.gstRate as number) >= 0 ? Number(l.gstRate) : null,
      lineTotal: Number.isFinite(l.lineTotal as number) && (l.lineTotal as number) >= 0 ? Number(l.lineTotal) : null })))
  return parsed
}
