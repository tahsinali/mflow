import { apiGet } from '../api/client'
import PoWorkbench, { type PoItem } from '../po/PoWorkbench'

interface RawItem { _id: string; name: string; unit?: string; onHand?: number; status?: 'ok' | 'amber' | 'red' | 'out'; parLevel?: number; preferredVendorId?: string | null }
const loadItems = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: RawItem[] }>('/raw-materials?exclude=additive')
  return (r.items ?? []).map(m => ({
    id: m._id, name: m.name, unit: m.unit, onHand: m.onHand, status: m.status,
    parLevel: m.parLevel, preferredVendorId: m.preferredVendorId ? String(m.preferredVendorId) : undefined,
  }))
}

export default function RawPoPage() {
  return (
    <PoWorkbench config={{
      title: 'Raw Material Purchase Orders',
      apiBase: '/raw-materials/po',
      itemNoun: 'material',
      qtyLabel: 'Qty',
      generateDraftsEndpoint: '/raw-materials/po/draft',
      loadItems,
      richStock: true,
      links: [
        { href: '/admin', label: '← System Admin' },
        { href: '/raw-materials', label: '→ Raw Materials Stock' },
        { href: '/raw-materials/invoices', label: '+ Ingest Invoice PDF', primary: true },
      ],
      receiveMode: 'qty',
      receiveHint: 'Records a passing receipt against this PO. For a QC hold, inward on the Raw Materials Stock page instead.',
    }} />
  )
}
