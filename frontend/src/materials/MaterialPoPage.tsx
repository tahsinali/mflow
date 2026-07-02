import { apiGet } from '../api/client'
import PoWorkbench, { type PoItem } from '../po/PoWorkbench'

const loadItems = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: { _id: string; name: string }[] }>('/materials')
  return (r.items ?? []).map(m => ({ id: m._id, name: m.name }))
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
      links: [
        { href: '/admin', label: '← System Admin' },
        { href: '/materials', label: '→ Packing Materials' },
        { href: '/materials/invoices', label: '+ Ingest Invoice PDF', primary: true },
      ],
      receiveMode: 'qty',
    }} />
  )
}
