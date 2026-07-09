import { apiGet } from '../api/client'
import PoWorkbench, { type PoItem } from '../po/PoWorkbench'

interface PackItem { _id: string; name: string; category?: string; unit?: string; onHand?: number; status?: 'ok' | 'amber' | 'red' | 'out'; parLevel?: number; preferredVendorId?: string | null }
const loadItems = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: PackItem[] }>('/materials')
  // Show the material TYPE alongside the name so variants are distinguishable
  // (e.g. "Sharbati 1kg front label" vs "Sharbati 1kg blank pouch").
  return (r.items ?? []).map(m => ({
    id: m._id,
    name: m.category ? `${m.name} ${m.category.replace(/_/g, ' ')}` : m.name,
    unit: m.unit, onHand: m.onHand, status: m.status, parLevel: m.parLevel,
    preferredVendorId: m.preferredVendorId ? String(m.preferredVendorId) : undefined,
  }))
}

export default function MaterialPoPage() {
  return (
    <PoWorkbench config={{
      title: 'Packing Material Purchase Orders',
      apiBase: '/materials/po',
      itemNoun: 'material',
      qtyLabel: 'Qty',
      generateDraftsEndpoint: '/materials/po/draft',
      loadItems,
      richStock: true,
      links: [
        { href: '/admin', label: '← System Admin' },
        { href: '/materials', label: '→ Packing Materials' },
        { href: '/materials/invoices', label: '+ Ingest Invoice PDF', primary: true },
      ],
      receiveMode: 'qty',
    }} />
  )
}
