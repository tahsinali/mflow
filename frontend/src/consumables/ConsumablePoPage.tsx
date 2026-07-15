import { apiGet } from '../api/client'
import PoWorkbench, { type PoItem } from '../po/PoWorkbench'

interface ConsumableItem { _id: string; name: string; unit?: string; onHand?: number; status?: 'ok' | 'amber' | 'red' | 'out'; parLevel?: number; preferredVendorId?: string | null; unitCost?: number; gstRate?: number }
const loadItems = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: ConsumableItem[] }>('/consumables')
  return (r.items ?? []).map(m => ({
    id: m._id, name: m.name, unit: m.unit, onHand: m.onHand, status: m.status,
    parLevel: m.parLevel, preferredVendorId: m.preferredVendorId ? String(m.preferredVendorId) : undefined,
    // Pre-fill the PO line's price + GST from config (editable per line).
    defaultCost: m.unitCost, defaultGst: m.gstRate,
  }))
}

export default function ConsumablePoPage() {
  return (
    <PoWorkbench config={{
      title: 'Consumables Purchase Orders',
      apiBase: '/consumables/po',
      itemNoun: 'consumable',
      qtyLabel: 'Qty',
      generateDraftsEndpoint: '/consumables/po/draft',
      loadItems,
      richStock: true,
      links: [
        { href: '/consumables', label: '→ Consumables Stock', primary: true },
      ],
      receiveMode: 'qty',
      receiveHint: 'Records goods received against this PO and adds them to consumables stock.',
    }} />
  )
}
