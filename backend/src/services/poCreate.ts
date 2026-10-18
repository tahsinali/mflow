import ClientSkuMapping from '../models/ClientSkuMapping'

// Production jobs are no longer created from Sales Orders (Tahsin 2026-10-18: "i am generating them but no one is
// fulfilling them"). A Sales Order is live as soon as it is in review — demand, the Task Planner, dispatch and invoicing
// all read it directly. What is left here is the SKU-confirmation gate the inbound-PO emails report on.

// Which of `lines` ride a SKU this client has NOT confirmed yet (an LLM-proposed mapping parked `pending`).
// Scoped to THIS client: SKU codes are not unique across clients (Hyperpure and Blinkit share item
// codes; FirstClub's BLR and HYD GSTINs share theirs), and an unscoped lookup let another client's
// `pending` mapping shadow this client's `confirmed` one — holding every Hyperpure PO from 17 Sep.
// A draft with no GSTIN (manual, not yet filled in) keeps the old org-wide lookup.
export async function unconfirmedSkusFor(
  orgId: string, gstin: string | undefined, lines: any[],
): Promise<{ clientSku: string; productLabel: string }[]> {
  const skus = [...new Set(lines.map(l => l.clientSku).filter(Boolean))]
  if (!skus.length) return []
  const maps = await ClientSkuMapping.find({ orgId, clientSku: { $in: skus }, ...(gstin ? { clientGstin: gstin } : {}) })
    .select('clientSku status')
  const statusBySku = new Map(maps.map(m => [m.get('clientSku') as string, m.get('status') as string]))
  return lines
    .filter(l => statusBySku.get(l.clientSku) !== 'confirmed')
    .map(l => ({ clientSku: l.clientSku, productLabel: l.productLabel ?? l.description ?? l.clientSku }))
}
