import { Types } from 'mongoose'
import Challan from '../models/Challan'
import Organization from '../models/Organization'
import { assignChallanNo } from './challanNumber'
import { gstMode } from './gst'
import { upsertReceivableForChallan, reconcileReceivableCreditForPo } from './accountEntries'
import { isPoClosed } from './dispatchOps'
import { maybeCompletePoByNumber } from './poExpiry'
import { issueInvoice } from './invoiceIssue'
import { reReconcilePoGrn } from './grnReceipt'
import { getPoDispatchLines } from './poDispatchDetail'

// Create Invoice -> Dispatch, for one PO. Lifted out of routes/challans.ts so the single-PO and the
// multi-PO surfaces run the SAME code: a batch dispatch is N of these, not a second implementation
// that can drift from the first.
//
// Split deliberately into a VALIDATE half and a COMMIT half. Nothing in validate() writes, and
// everything that can reject a dispatch — the PO being closed, a quantity above what's still owed, a
// SKU with no price/HSN/rate — lives there. That split is what lets a batch check every PO before it
// writes the first one: an MS invoice number consumed by an attempt that then errored is a gap in a
// GST-filed series and cannot be quietly reused.

export class DispatchError extends Error {
  constructor(public code: string, public detail: Record<string, unknown> = {}) { super(code) }
}

export interface WantedLine { clientSku: string; units: number; batchCode?: string }

// Fold the caller's entries into one row per SKU — the same SKU twice in a payload is a client-side
// mistake, not two shipments.
export function foldLines(inLines: unknown[]): Map<string, { units: number; batchCode: string }> {
  const wanted = new Map<string, { units: number; batchCode: string }>()
  for (const raw of inLines) {
    const l = raw as Record<string, unknown>
    const sku = String(l?.clientSku ?? '')
    const units = Number(l?.units) || 0
    if (!sku || units <= 0) continue
    const prev = wanted.get(sku)
    wanted.set(sku, {
      units: (prev?.units ?? 0) + units,
      batchCode: (typeof l?.batchCode === 'string' ? l.batchCode.trim() : '') || prev?.batchCode || '',
    })
  }
  return wanted
}

export interface PreparedDispatch {
  poNumber: string
  clientGstin: string
  clientName: string | null
  challanLines: Record<string, unknown>[]
  units: number
}

// Read-only. Throws DispatchError on anything that would reject the dispatch; writes nothing.
export async function preparePoDispatch(
  orgId: string, poNumber: string, clientGstin: string, inLines: unknown[],
): Promise<PreparedDispatch> {
  if (await isPoClosed(orgId, poNumber, clientGstin)) throw new DispatchError('po_closed', { poNumber })
  const { header, lines } = await getPoDispatchLines(orgId, poNumber, clientGstin)
  const bySku = new Map(lines.map(l => [l.clientSku, l]))

  const wanted = foldLines(inLines)
  if (!wanted.size) throw new DispatchError('nothing_to_dispatch', { poNumber })

  const challanLines: Record<string, unknown>[] = []
  for (const [sku, w] of wanted) {
    const line = bySku.get(sku)
    if (!line) throw new DispatchError('sku_not_on_po', { poNumber, clientSku: sku })
    // Never ship more than the PO ordered.
    if (w.units > line.remainingUnits + 1e-6) {
      throw new DispatchError('exceeds_remaining', { poNumber, clientSku: sku, remainingUnits: line.remainingUnits, entered: w.units })
    }
    // A tax invoice cannot be raised without a taxable value, an HSN or a rate.
    if (line.unitSellPrice == null || line.gstRate == null || !line.hsn) {
      throw new DispatchError('pricing_missing', { poNumber, skus: [sku] })
    }
    challanLines.push({
      clientSku: sku, productLabel: line.productLabel, batchCode: w.batchCode || null,
      packSizeGrams: line.packSizeGrams, dispatchedUnits: w.units,
      dispatchedWeightKg: line.packSizeGrams ? (w.units * line.packSizeGrams) / 1000 : undefined,
      unitSellPrice: line.unitSellPrice, hsn: line.hsn, gstRate: line.gstRate, coo: line.coo,
    })
  }
  return {
    poNumber, clientGstin, clientName: header.clientName,
    challanLines, units: challanLines.reduce((s, l) => s + (l.dispatchedUnits as number), 0),
  }
}

export interface CommittedDispatch {
  poNumber: string
  invoiceId: string
  invoiceNo: string
  challanId: string
  challanNo: string | null
  invoiceTotal: number
  units: number
}

// Writes. Only call with a PreparedDispatch that validate() already returned.
export async function commitPoDispatch(
  orgId: string, prepared: PreparedDispatch,
  opts: { uid: string; orgGstin: string | null; dispatchedAt: Date; ewayBillNo?: string },
): Promise<CommittedDispatch> {
  const mode = gstMode(prepared.clientGstin, opts.orgGstin ?? undefined)
  const challan = await Challan.create({
    orgId, clientGstin: prepared.clientGstin, clientName: prepared.clientName,
    poNumbers: [prepared.poNumber], challanNo: await assignChallanNo(orgId),
    lines: prepared.challanLines, createdBy: opts.uid,
    gstMode: mode, status: 'dispatched', dispatchedBy: opts.uid, dispatchedAt: opts.dispatchedAt,
  })

  // The number is drawn here, once everything that could reject the dispatch has passed.
  const invoice = await issueInvoice({
    orgId, challanId: challan._id as Types.ObjectId, poNumber: prepared.poNumber,
    clientGstin: prepared.clientGstin, clientName: prepared.clientName,
    gstMode: mode, issuedBy: opts.uid, issuedAt: opts.dispatchedAt,
    lines: prepared.challanLines as any,
  })
  // The invoice number IS this consignment's accounting reference — it is what reconciles the
  // receivable and what the client's GRN cites back at us.
  challan.set({
    invoiceNo: invoice.get('invoiceNo'), externalInvoiceNo: invoice.get('invoiceNo'),
    invoiceNoSource: 'dispatch', invoiceNoSetBy: opts.uid,
    ...(opts.ewayBillNo ? { ewayBillNo: opts.ewayBillNo } : {}),
  })
  await challan.save()

  const { poNumber, clientGstin } = prepared
  try { await upsertReceivableForChallan(orgId, challan.toObject()) } catch (e) { console.error('[ar gen] non-fatal:', e) }
  try { await reReconcilePoGrn(orgId, poNumber, clientGstin) } catch (e) { console.error('[grn re-reconcile] non-fatal:', e) }
  try { await maybeCompletePoByNumber(orgId, poNumber, clientGstin) } catch (e) { console.error('[maybeCompletePo] non-fatal:', e) }
  try { await reconcileReceivableCreditForPo(orgId, poNumber, clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }

  return {
    poNumber, invoiceId: String(invoice._id), invoiceNo: invoice.get('invoiceNo'),
    challanId: String(challan._id), challanNo: challan.get('challanNo') ?? null,
    invoiceTotal: Number(invoice.get('invoiceTotal')) || 0, units: prepared.units,
  }
}

export async function orgGstinOf(orgId: string): Promise<string | null> {
  const org = await Organization.findOne({ slug: orgId }).select('company.gstin').lean() as any
  return org?.company?.gstin ?? null
}
