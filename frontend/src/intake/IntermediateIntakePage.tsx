// frontend/src/intake/IntermediateIntakePage.tsx
import { getRawStock } from '../rawmaterials/api'
import PoWorkbench, { type PoItem } from '../po/PoWorkbench'

// Add/Update Stock for intermediate goods = PO-only, mirroring Packing Materials (/materials/po).
// On-hand levels live on the Stock Levels page (/stock). Line-items = non-grain materials (additives
// + intermediate raw), since grain is milled rather than bought as-is.
const loadItems = async (): Promise<PoItem[]> => {
  const r = await getRawStock('exclude=grain')
  return (r.items ?? []).map(m => ({
    id: m._id, name: m.name, unit: m.unit, onHand: m.onHand, status: m.status,
    parLevel: m.parLevel, preferredVendorId: (m as any).preferredVendorId ? String((m as any).preferredVendorId) : undefined,
  }))
}

export default function IntermediateIntakePage() {
  return (
    <PoWorkbench config={{
      title: 'Intermediate Goods Purchase Orders',
      apiBase: '/intermediate-materials/po',
      itemNoun: 'material',
      qtyLabel: 'kg',
      loadItems,
      richStock: true,
      links: [
        { href: '/admin', label: '← System Admin' },
        { href: '/stock', label: '→ Intermediate-Goods Stock' },
      ],
      receiveMode: 'qty',
    }} />
  )
}
