import { Types } from 'mongoose'
import Organization from '../models/Organization'
import ClientTerms from '../models/ClientTerms'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Invoice from '../models/Invoice'
import { assignMsInvoiceNo } from './challanNumber'
import { draftForMemberPo } from './dispatchOps'
import { gstMode, gstStateName } from './gst'
import { invoiceTotals, InvoiceLine, InvoiceSnapshot } from './invoicePdf'
import { skuName } from './skuName'

// Issue the tax invoice for one dispatch. Everything the document will ever show is captured HERE, at
// the moment of issue, and stored — the PDF is a pure render of that snapshot. Nothing downstream
// reads a live master, so correcting a client address or a SKU price tomorrow cannot rewrite an
// invoice already sent and filed.
//
// The number is drawn LAST, after every lookup that could fail: an MS number consumed by an attempt
// that then errored would leave a gap in a GST-filed series.

// Clients whose invoice prints a UPC column. The code is the one piece of per-client variation left in
// the layout; everything else is identical for everyone (Tahsin 2026-10-13).
const UPC_CLIENT_NAMES = [/moksh/i, /noice/i]

export interface IssueInput {
  orgId: string
  challanId: Types.ObjectId
  poNumber: string
  clientGstin: string
  clientName?: string | null
  gstMode?: 'intra' | 'inter'
  issuedBy: string
  issuedAt?: Date
  isTest?: boolean
  notes?: string | null
  // Ship To typed / edited on the dispatch screen. Wins over the PO's parsed delivery address; blank =
  // use the PO's (which is what an older PO, or a missed parse, does not have — hence the box).
  shipTo?: string | null
  // The dispatched lines, as written on the challan.
  lines: { clientSku: string; productLabel?: string | null; dispatchedUnits: number; packSizeGrams?: number | null; unitSellPrice?: number | null; hsn?: string | null; gstRate?: number | null }[]
}

export async function buildInvoiceSnapshot(input: IssueInput): Promise<Omit<InvoiceSnapshot, 'invoiceNo'>> {
  const [org, terms, maps, draft] = await Promise.all([
    Organization.findOne({ slug: input.orgId }).select('name company').lean() as any,
    ClientTerms.findOne({ orgId: input.orgId, clientGstin: input.clientGstin }).lean() as any,
    ClientSkuMapping.find({ orgId: input.orgId, clientGstin: input.clientGstin, clientSku: { $in: input.lines.map(l => l.clientSku) } })
      .select('clientSku mrp productLabel').lean() as any,
    draftForMemberPo(input.orgId, input.poNumber, input.clientGstin),
  ])
  // The ship-to is THIS member PO's delivery address, not the run's: a merged NOICE run holds POs for
  // two warehouses, and each invoice goes to its own.
  const member = ((draft?.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === input.poNumber && s.clientGstin === input.clientGstin)
  const co = org?.company ?? {}
  const mapBySku = new Map((maps as any[]).map(m => [m.clientSku, m]))
  const clientName = input.clientName ?? terms?.clientName ?? null
  const showUpc = UPC_CLIENT_NAMES.some(re => re.test(String(clientName ?? '')))

  const lines: InvoiceLine[] = input.lines
    .filter(l => (Number(l.dispatchedUnits) || 0) > 0)
    .map(l => {
      const qty = Number(l.dispatchedUnits) || 0
      // Per-unit taxable value is the price we actually billed — the PO's line price, snapshotted onto
      // the challan at dispatch. Never the SKU master, which is a reference default that drifts.
      const unit = Number(l.unitSellPrice) || 0
      const m = mapBySku.get(l.clientSku)
      return {
        itemName: skuName(l.productLabel ?? m?.productLabel, l.packSizeGrams ?? m?.packSizeGrams) ?? l.clientSku,
        quantity: qty,
        hsn: l.hsn ?? null,
        // The UPC is the client's own code for the item, which IS the clientSku for the clients that
        // print one.
        upc: showUpc ? l.clientSku : null,
        taxableValue: unit,
        mrp: m?.mrp ?? null,
        totalTaxableValue: Math.round(qty * unit * 100) / 100,
        gstRate: Number(l.gstRate ?? m?.gstRate ?? 0) || 0,
      }
    })

  return {
    invoiceDate: input.issuedAt ?? new Date(),
    seller: {
      legalName: co.legalName ?? org?.name ?? null,
      address: co.billingAddress ?? null,
      gstin: co.gstin ?? null, pan: co.pan ?? null, cin: co.cin ?? null,
      phone: co.contactPhone ?? null, email: co.contactEmail ?? null, website: co.website ?? null,
    },
    buyer: {
      customerCode: terms?.customerCode ?? null,
      // The billing address printed on THIS PO wins; Client Setup is the fallback for POs that print none
      // (and for every PO ingested before the parser read it).
      name: clientName, address: member?.billingAddress ?? terms?.address ?? null, gstin: input.clientGstin,
      // Client Setup wins; otherwise the state the buyer's GSTIN is registered in, which is never wrong for it.
      stateName: terms?.stateName || gstStateName(input.clientGstin), country: 'India', pin: terms?.pin ?? null,
    },
    shipTo: { address: input.shipTo?.trim() || member?.deliveryAddress || null },
    notes: input.notes?.trim() || null,
    stateName: co.stateName ?? null,
    cityName: co.cityName ?? null,
    // Place of supply for goods is where they're delivered. Client Setup can say so explicitly; otherwise it is the
    // buyer GSTIN's state — each client GSTIN is a per-state registration, and we deliver into that state.
    placeOfSupply: terms?.placeOfSupply || gstStateName(input.clientGstin),
    poNumber: input.poNumber,
    showUpc,
    gstMode: input.gstMode ?? gstMode(input.clientGstin, co.gstin),
    lines,
  } as Omit<InvoiceSnapshot, 'invoiceNo'>
}

// Issue and persist. Returns the stored document; the PDF is rendered on demand from it.
export async function issueInvoice(input: IssueInput) {
  const snap = await buildInvoiceSnapshot(input)
  const t = invoiceTotals(snap.lines, snap.gstMode)
  const invoiceNo = await assignMsInvoiceNo(input.orgId)   // last, so a failed build never burns one
  return Invoice.create({
    orgId: input.orgId, invoiceNo, invoiceDate: snap.invoiceDate,
    challanId: input.challanId, poNumber: input.poNumber, clientGstin: input.clientGstin,
    seller: snap.seller, buyer: snap.buyer, shipTo: snap.shipTo, notes: snap.notes,
    stateName: snap.stateName, cityName: snap.cityName, placeOfSupply: snap.placeOfSupply,
    showUpc: snap.showUpc, gstMode: snap.gstMode, lines: snap.lines,
    taxableTotal: t.taxableTotal, taxTotal: t.taxTotal, invoiceTotal: t.invoiceTotal,
    issuedBy: input.issuedBy, isTest: !!input.isTest,
  })
}

// The stored document, in the shape the renderer wants.
export function snapshotOf(inv: any): InvoiceSnapshot {
  return {
    invoiceNo: inv.invoiceNo, invoiceDate: inv.invoiceDate,
    seller: inv.seller ?? {}, buyer: inv.buyer ?? {}, shipTo: inv.shipTo ?? null, notes: inv.notes ?? null,
    stateName: inv.stateName, cityName: inv.cityName, placeOfSupply: inv.placeOfSupply,
    poNumber: inv.poNumber, showUpc: !!inv.showUpc, gstMode: inv.gstMode ?? 'intra',
    lines: (inv.lines ?? []) as InvoiceLine[],
    cancelled: !!inv.voidedAt,
  }
}
