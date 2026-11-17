import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiPut, apiDelete } from '../api/client'
import { MaterialCombobox } from '../materials/MaterialCombobox'
import OurSkuPicker, { type OurSkuOption } from './OurSkuPicker'
const NEW_OUR_SKU = '__new__'  // the table dropdown's "Add a new code" choice; never saved as a code
import RecordGrid, { type GridCol } from '../inventory/RecordGrid'
import BomCsv from './BomCsv'

interface Mapping {
  _id: string
  clientName?: string
  clientShortName?: string | null
  clientGstin: string
  clientSku: string
  ourSku?: string | null
  newOurSku?: boolean   // draft-only: the picker's "Add a new code" (the server refuses unknown codes without it)
  grainVariety: string | null
  productLabel: string
  shortLabel?: string
  packSizeGrams?: number
  packForm: 'pouch' | 'jar' | 'carton'
  productionMode: 'in_house' | 'outsourced' | 'repack'
  onRolls?: boolean   // packed from film rolls on the FFS (Task Planner plans it as its own row)
  nlc?: number | null
  mrp?: number | null
  sellingPrice?: number | null
  gstRate?: number | null
  noiceSkuCode?: string | null
  status: 'pending' | 'confirmed'
}

interface Material { _id: string; name: string; size?: string; category: string }
interface BomLine { materialId: string; qty: number; isDefault: boolean }

const MODES = ['in_house', 'outsourced', 'repack'] as const
const MODE_LABEL: Record<typeof MODES[number], string> = {
  in_house: 'In-house — we mill & pack',
  repack: 'We pack it (arrives pre-made / loose)',
  outsourced: 'Dispatch only (arrives packed & labelled)',
} as const
const PRICE_LABEL = { nlc: 'NLC', mrp: 'MRP', sellingPrice: 'Selling' } as const

// A live client PO quoting a different price from the one held here. The PO wins for the order itself
// — it is the contract, and it is what we invoice — so this is about getting THIS row right, which is
// why it is settled on the row rather than on a screen of its own.
interface PriceMismatch {
  clientGstin: string; clientSku: string
  masterPrice: number; poPrice: number; difference: number; poNumbers: string[]
}
const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// One move of a master price. An audit trail, not effective dating — see models/PriceChange.
interface PriceChange {
  _id: string; field: 'nlc' | 'sellingPrice' | 'mrp'
  oldPrice: number | null; newPrice: number | null
  reason: 'po_discrepancy' | 'manual'; poNumber: string | null
  changedBy: string; createdAt: string
}
const priceVal = (n: number | null) => (n == null ? '—' : inr(n))
const when = (d: string) => new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: '2-digit' })

// Friendly text for the BOM-save guard codes the backend can return.
const bomErrText = (raw: string): string => {
  let code = ''
  try { code = JSON.parse(raw)?.error ?? '' } catch { /* non-JSON */ }
  if (code === 'ambiguous_packaging_mode')
    return 'A BOM must use EITHER labels + a blank container (pouch/jar), OR a printed pouch — not both, and not neither.'
  return "Couldn't save the BOM — check the connection."
}

// The Our SKU code guard (routes/skuCatalog checkOurSku). null = not one of its codes.
const ourSkuErrText = (e: unknown): string | null => {
  let code = ''
  try { code = JSON.parse((e as Error).message)?.error ?? '' } catch { /* non-JSON */ }
  if (code === 'unknown_our_sku') return "That Our SKU code doesn't exist. Pick it from the list, or choose “Add a new code”."
  if (code === 'invalid_our_sku') return 'Our SKU codes are letters, digits and dashes, e.g. MS-RAGI-500G.'
  return null
}

export default function SkuCatalogPage() {
  const nav = useNavigate()
  const [items, setItems] = useState<Mapping[]>([])
  // Table (spreadsheet: every flat field, sort / search / CSV bulk edit) or Cards (BOM, price history, PO price, confirm).
  const [view, setView] = useState<'table' | 'cards'>(() => { try { return localStorage.getItem('sku.view') === 'cards' ? 'cards' : 'table' } catch { return 'table' } })
  const pickView = (v: 'table' | 'cards') => { setView(v); try { localStorage.setItem('sku.view', v) } catch { /* storage off */ } }
  const [materials, setMaterials] = useState<Material[]>([])
  const [productKeys, setProductKeys] = useState<string[]>([])          // ProductConfig keys — the material key for in_house (milled) SKUs
  const [bulkVarieties, setBulkVarieties] = useState<string[]>([])      // non-grain RawMaterial varietyKeys — the bulk/intermediate material key for repack SKUs
  const [bomCount, setBomCount] = useState<Record<string, number>>({}) // productSku → line count
  const [draft, setDraft] = useState<Record<string, Partial<Mapping>>>({})
  const [busy, setBusy] = useState<{ id: string; action: 'save' | 'confirm' } | null>(null)
  const [savedId, setSavedId] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  // Manual "Add SKU" — the create path the PO parser doesn't cover.
  const [adding, setAdding] = useState(false)
  const [addBusy, setAddBusy] = useState(false)
  const [newSku, setNewSku] = useState<Record<string, string>>({})
  const [codes, setCodes] = useState<OurSkuOption[]>([])
  const nf = (k: string) => (e: { target: { value: string } }) => setNewSku(s => ({ ...s, [k]: e.target.value }))

  // BOM editor (one open at a time, keyed by the card's clientSku)
  // Price disagreements, keyed client+SKU so a card can find its own without a scan.
  const [mismatches, setMismatches] = useState<Record<string, PriceMismatch>>({})
  const [priceBusy, setPriceBusy] = useState<string | null>(null)
  // Price history, fetched per SKU on demand — most cards are never opened, so loading every trail up
  // front would be a lot of rows nobody reads.
  const [historyFor, setHistoryFor] = useState<string | null>(null)
  const [history, setHistory] = useState<PriceChange[]>([])
  const [openBomSku, setOpenBomSku] = useState<string | null>(null)
  const [bomLines, setBomLines] = useState<BomLine[]>([])
  const [bomErr, setBomErr] = useState<string | null>(null)
  const [bomSaving, setBomSaving] = useState(false)

  // Settle a price disagreement from the row it belongs to. "Use the PO price" writes THIS row's NLC;
  // "keep ours" records that someone looked and decided. Either way the banner goes.
  async function settlePrice(m: Mapping, action: 'accept_po' | 'keep_master', poPrice: number) {
    const key = `${m.clientGstin}::${m.clientSku}`
    setPriceBusy(key)
    try {
      await apiPost('/price-discrepancies/resolve', {
        clientGstin: m.clientGstin, clientSku: m.clientSku, action, poPrice,
        poNumber: mismatches[key]?.poNumbers?.[0] ?? null,
      })
      setMismatches(prev => { const n = { ...prev }; delete n[key]; return n })
      if (action === 'accept_po') await load()
    } catch { /* surfaced by the row staying put */ } finally { setPriceBusy(null) }
  }

  async function toggleHistory(m: Mapping) {
    const key = `${m.clientGstin}::${m.clientSku}`
    if (historyFor === key) { setHistoryFor(null); return }
    setHistoryFor(key); setHistory([])
    try {
      const r = await apiGet<{ rows: PriceChange[] }>(
        `/price-discrepancies/history?clientGstin=${encodeURIComponent(m.clientGstin)}&clientSku=${encodeURIComponent(m.clientSku)}`)
      setHistory(r.rows)
    } catch { setHistory([]) }
  }

  const load = async () => {
    const [cat, mism, mat, boms, cfgs, raws, ourSkus] = await Promise.all([
      apiGet<Mapping[]>('/sku-catalog'),
      apiGet<{ rows: PriceMismatch[] }>('/price-discrepancies').catch(() => ({ rows: [] as PriceMismatch[] })),
      apiGet<{ items: Material[] }>('/materials'),
      apiGet<{ items: { productSku: string; lineCount: number }[] }>('/materials/boms'),
      apiGet<{ productKey: string }[]>('/product-config'),
      apiGet<{ items: { varietyKey: string; category: string }[] }>('/raw-materials'),
      apiGet<OurSkuOption[]>('/sku-catalog/our-skus').catch(() => [] as OurSkuOption[]),
    ])
    setItems(cat)
    setCodes(ourSkus)
    setMismatches(Object.fromEntries(mism.rows.map(r => [`${r.clientGstin}::${r.clientSku}`, r])))
    setMaterials(mat.items)
    setProductKeys(cfgs.map(c => c.productKey))
    // Bulk/intermediate materials = non-grain raw materials; their varietyKey is what a repack SKU's grainVariety must match.
    setBulkVarieties([...new Set(raws.items.filter(r => r.category !== 'grain').map(r => r.varietyKey).filter(Boolean))])
    setBomCount(Object.fromEntries(boms.items.map(b => [b.productSku, b.lineCount])))
    setDraft({})
  }
  useEffect(() => { load() }, [])

  const field = (m: Mapping) => ({ ...m, ...draft[m._id] })
  const edit = (id: string, patch: Partial<Mapping>) => setDraft(d => ({ ...d, [id]: { ...d[id], ...patch } }))

  // grainVariety is the SKU's material key — a dropdown, not free text, so it can't be mistyped.
  // The valid set depends on how the SKU is produced: an in_house SKU draws a milled product (ProductConfig
  // key); a repack SKU draws a bulk/intermediate material (non-grain RawMaterial varietyKey — the exact thing
  // the fill-time deduction resolves against); an outsourced SKU has no bulk material (drawn from FG at dispatch).
  // Any current value not in the active set stays selectable ('(not configured)') so we never silently blank it.
  const varietyLabel = (mode?: string | null) =>
    mode === 'repack' ? 'Bulk material' : mode === 'outsourced' ? 'Material (n/a for dispatch only)' : 'Grain variety'
  const varietyOptions = (current?: string | null, mode?: string | null) => {
    const source = mode === 'repack' ? bulkVarieties : mode === 'outsourced' ? [] : productKeys
    const keys = current && !source.includes(current) ? [current, ...source] : source
    return (
      <>
        <option value="">— None —</option>
        {keys.map(k => <option key={k} value={k}>{k}{source.includes(k) ? '' : ' (not configured)'}</option>)}
      </>
    )
  }

  // A SKU needs a packing BOM when it's packed in-house (in_house or repack) and has no BOM lines yet.
  // Outsourced finished goods arrive pre-packed, so they don't consume packing materials here.
  const hasBom = (m: Mapping) => (bomCount[m.clientSku] ?? 0) > 0
  const needsBom = (m: Mapping) => m.productionMode !== 'outsourced' && !hasBom(m)

  const MODE_SHORT: Record<string, string> = { in_house: 'In-house', repack: 'We pack it', outsourced: 'Dispatch only' }
  const cols = useMemo<GridCol<Mapping>[]>(() => {
    const priceCol = (key: 'nlc' | 'mrp' | 'sellingPrice', label: string, title: string): GridCol<Mapping> =>
      ({ key, label, kind: 'num', optional: true, width: 'min-w-[5.5rem]', title, toBody: v => (v === '' ? null : v) })
    return [
      { key: 'productLabel', label: 'Product', kind: 'text', required: true, width: 'min-w-[15rem]' },
      { key: 'client', label: 'Client', kind: 'readonly', width: 'min-w-[8rem]', get: m => m.clientShortName || m.clientName || '(own brand)' },
      { key: 'clientSku', label: 'Client SKU', kind: 'readonly', width: 'min-w-[7rem]' },
      { key: 'ourSku', label: 'Our SKU', kind: 'select', width: 'min-w-[11rem]', title: 'The catalog code — pick an existing one; a new code is added on the card',
        options: [{ v: '', label: '' }, ...codes.map(c => ({ v: c.code, label: c.code })), { v: NEW_OUR_SKU, label: '＋ Add a new code…' }] },
      { key: 'shortLabel', label: 'Short label', kind: 'text', width: 'min-w-[8rem]' },
      { key: 'productionMode', label: 'Made how', kind: 'select', width: 'min-w-[8rem]', options: MODES.map(md => ({ v: md, label: MODE_SHORT[md] })) },
      { key: 'grainVariety', label: 'Material', kind: 'select', width: 'min-w-[9rem]',
        title: 'In-house: a milled product · We pack it: a bulk / intermediate material · Dispatch only: none',
        options: m => {
          const source = m.productionMode === 'repack' ? bulkVarieties : m.productionMode === 'outsourced' ? [] : productKeys
          return [{ v: '', label: '' }, ...source.map(k => ({ v: k, label: k }))]
        },
        toBody: v => (v === '' ? null : v) },
      { key: 'packSizeGrams', label: 'Pack (g)', kind: 'num', optional: true, width: 'min-w-[5rem]', validate: v => (v === '' || Number(v) > 0 ? null : 'Pack size must be more than 0 g.') },
      { key: 'packForm', label: 'Form', kind: 'select', width: 'min-w-[5.5rem]', options: [{ v: 'pouch', label: 'pouch' }, { v: 'jar', label: 'jar' }, { v: 'carton', label: 'carton' }] },
      { key: 'onRolls', label: 'On rolls', kind: 'select', width: 'min-w-[5rem]', title: 'Packed from film rolls on the FFS (no stickering / batch-coding)',
        get: m => (m.onRolls ? 'true' : 'false'), options: [{ v: 'false', label: 'No' }, { v: 'true', label: 'Yes' }], toBody: v => v === 'true' },
      priceCol('nlc', 'NLC ₹', 'Net landing cost the client pays per unit'),
      priceCol('mrp', 'MRP ₹', 'Printed MRP'),
      priceCol('sellingPrice', 'Selling ₹', 'Selling price per unit'),
      { key: 'gstRate', label: 'GST %', kind: 'num', width: 'min-w-[4.5rem]', validate: v => (Number(v) <= 100 ? null : 'GST must be 100% or less.') },
      { key: 'noiceSkuCode', label: 'NOICE code', kind: 'text', width: 'min-w-[7rem]' },
      { key: 'status', label: 'Status', kind: 'readonly', width: 'min-w-[6rem]', get: m => (m.status === 'pending' ? 'Needs confirming' : 'Confirmed'),
        render: m => <span className={m.status === 'pending' ? 'font-bold text-warn' : ''}>{m.status === 'pending' ? 'Needs confirming' : 'Confirmed'}</span> },
      { key: 'bom', label: 'Packing BOM', kind: 'readonly', width: 'min-w-[7rem]', get: m => (m.productionMode === 'outsourced' ? 'n/a' : hasBom(m) ? `${bomCount[m.clientSku]} line(s)` : 'NEEDS BOM'),
        render: m => (m.productionMode === 'outsourced' ? <span className="text-ink-faint">n/a</span> : hasBom(m) ? `${bomCount[m.clientSku]} line(s)` : <span className="font-bold text-warn">NEEDS BOM</span>) },
    ]
  }, [codes, productKeys, bulkVarieties, bomCount])   // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (m: Mapping) => {
    const d = draft[m._id]; if (!d) return
    setBusy({ id: m._id, action: 'save' }); setSavedId(null); setErr(null)
    try {
      await apiPatch(`/sku-catalog/${m._id}`, d); await load()
      setSavedId(m._id)
    } catch (e) {
      setErr(ourSkuErrText(e) ?? `Couldn't save ${m.clientSku} — check the backend connection.`)
    } finally {
      setBusy(null)
    }
  }
  // Delete a SKU mapping. Server returns 409 in_use if jobs/POs reference the clientSku; we surface
  // the counts and offer to force. Uses window.confirm because `confirm` is the confirm-mapping action.
  const del = async (m: Mapping) => {
    if (!window.confirm(`Delete the mapping for ${m.clientSku}? Future Sales Orders will simply re-propose it.`)) return
    setErr(null)
    try {
      await apiDelete(`/sku-catalog/${m._id}`); await load()
    } catch (e) {
      let body: { error?: string; refs?: { jobs?: number; pos?: number } } = {}
      try { body = JSON.parse((e as Error).message) } catch { /* non-JSON */ }
      if (body.error === 'in_use') {
        const r = body.refs ?? {}
        if (window.confirm(`${m.clientSku} is referenced by ${r.jobs ?? 0} job(s) and ${r.pos ?? 0} Sales Order(s). Delete the mapping anyway?`)) {
          try { await apiDelete(`/sku-catalog/${m._id}?force=true`); await load() } catch { setErr(`Couldn't delete ${m.clientSku}.`) }
        }
      } else { setErr(`Couldn't delete ${m.clientSku}.`) }
    }
  }
  const confirm = async (m: Mapping) => {
    setBusy({ id: m._id, action: 'confirm' }); setSavedId(null); setErr(null)
    try {
      if (draft[m._id]) await apiPatch(`/sku-catalog/${m._id}`, draft[m._id])
      await apiPost(`/sku-catalog/${m._id}/confirm`); await load()
    } catch (e) {
      setErr(ourSkuErrText(e) ?? `Couldn't confirm ${m.clientSku} — check the backend connection.`)
    } finally {
      setBusy(null)
    }
  }

  const createSku = async () => {
    const productLabel = (newSku.productLabel ?? '').trim()
    const ourSku = (newSku.ourSku ?? '').trim()
    const clientSku = (newSku.clientSku ?? '').trim()
    if (!productLabel || !(ourSku || clientSku)) { setErr('Give a product label and an “Our SKU” code (or a client SKU).'); return }
    setAddBusy(true); setErr(null)
    const body: Record<string, unknown> = {
      productLabel, ourSku: ourSku || undefined, clientSku: clientSku || undefined, newOurSku: newSku.newOurSku === '1',
      clientName: (newSku.clientName ?? '').trim() || undefined,
      clientGstin: (newSku.clientGstin ?? '').trim() || undefined,
      grainVariety: (newSku.grainVariety ?? '').trim() || undefined,
      packSizeGrams: newSku.packSizeGrams ? Number(newSku.packSizeGrams) : undefined,
      productionMode: newSku.productionMode || 'in_house',
    }
    const post = async (force: boolean) => { await apiPost('/sku-catalog', force ? { ...body, force: true } : body) }
    try {
      try {
        await post(false)
      } catch (e) {
        let body2: { error?: string; match?: { clientSku: string; productLabel: string; packSizeGrams: number | null } } = {}
        try { body2 = JSON.parse((e as Error).message) } catch { /* non-JSON */ }
        if (body2.error === 'possible_duplicate' && body2.match) {
          const mch = body2.match
          const sz = mch.packSizeGrams ? ` (${mch.packSizeGrams}g)` : ''
          if (!window.confirm(`This client already has “${mch.productLabel}”${sz} as SKU ${mch.clientSku} with the same pack size. Add this as a separate SKU anyway?`)) {
            setAddBusy(false); return
          }
          await post(true)   // operator confirmed it's genuinely distinct
        } else { throw e }
      }
      setAdding(false); setNewSku({}); await load()
    } catch (e) {
      let code = ''; try { code = JSON.parse((e as Error).message)?.error ?? '' } catch { /* non-JSON */ }
      setErr(code === 'duplicate_sku' ? 'A SKU with that client + code already exists.' : ourSkuErrText(e) ?? "Couldn't create the SKU — check the connection.")
    } finally { setAddBusy(false) }
  }

  const openBom = async (sku: string) => {
    setOpenBomSku(sku); setBomErr(null); setBomLines([])
    try {
      const res = await apiGet<{ lines: BomLine[] }>(`/materials/bom/${encodeURIComponent(sku)}`)
      setBomLines(res.lines.map(l => ({ materialId: String(l.materialId), qty: l.qty, isDefault: l.isDefault })))
    } catch { setBomLines([]) }
  }
  const closeBom = () => { setOpenBomSku(null); setBomLines([]); setBomErr(null) }
  const addBomLine = () => setBomLines(ls => [...ls, { materialId: '', qty: 1, isDefault: true }])
  const removeBomLine = (i: number) => setBomLines(ls => ls.filter((_, idx) => idx !== i))
  const editBomLine = (i: number, patch: Partial<BomLine>) =>
    setBomLines(ls => ls.map((l, idx) => idx === i ? { ...l, ...patch } : l))
  const saveBom = async (sku: string) => {
    setBomErr(null); setBomSaving(true)
    try {
      // Every line in the builder is a real consumed line (no default/alternative distinction).
      const lines = bomLines.filter(l => l.materialId && l.qty > 0).map(l => ({ ...l, isDefault: true }))
      await apiPut(`/materials/bom/${encodeURIComponent(sku)}`, { lines })
      closeBom(); await load()
    } catch (e) {
      setBomErr(bomErrText(e instanceof Error ? e.message : ''))
    } finally { setBomSaving(false) }
  }

  const inp = 'border border-line rounded px-2 py-1 text-sm'

  // Passive duplicate detection: two SKUs for the same client sharing a label + pack size are almost
  // certainly the same product entered twice (the '2x Protein Flour 400g' footgun). Badge both so a
  // reviewer notices — including PO-ingested dupes the create-time guard never sees.
  const dupKey = (m: Mapping) => `${m.clientGstin}|${(m.productLabel ?? '').toLowerCase().replace(/\s+/g, ' ').trim()}|${m.packSizeGrams ?? ''}`
  const dupKeys = (() => {
    const counts = new Map<string, number>()
    for (const m of items) counts.set(dupKey(m), (counts.get(dupKey(m)) ?? 0) + 1)
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k))
  })()
  const isDup = (m: Mapping) => dupKeys.has(dupKey(m))

  const pending = items.filter(i => i.status === 'pending')
  const confirmed = items.filter(i => i.status === 'confirmed')
  const missingBom = items.filter(needsBom).length

  const bomEditor = (sku: string) => (
    <div className="mt-2 space-y-2 bg-surface-alt rounded-lg p-2">
      {bomLines.map((line, i) => (
        <div key={i} className="grid grid-cols-[1fr_56px_auto] gap-1.5 items-center">
          <MaterialCombobox
            items={materials}
            value={line.materialId}
            onChange={id => editBomLine(i, { materialId: id })}
            placeholder="Search material…"
            inputClassName={`${inp} w-full`}
          />
          <input className={inp} type="number" min={0} step={1} value={line.qty}
            onChange={e => editBomLine(i, { qty: Number(e.target.value) })} placeholder="qty" />
          <button onClick={() => removeBomLine(i)} className="text-bad text-xs font-bold px-1" aria-label="Remove line">✕</button>
        </div>
      ))}
      <button onClick={addBomLine} className="text-xs text-accent">+ Add material</button>
      <p className="text-[10px] text-ink-faint">qty = pieces per unit packed. Sticker mode = labels + a blank pouch/jar; printed-pouch mode = a printed pouch (no labels).</p>
      {bomErr && <p className="text-[11px] text-bad">{bomErr}</p>}
      <div className="grid grid-cols-2 gap-2">
        <button onClick={() => saveBom(sku)} disabled={bomSaving} className="bg-accent text-white rounded py-1.5 text-xs disabled:opacity-40">
          {bomSaving ? 'Saving…' : 'Save BOM'}</button>
        <button onClick={closeBom} className="border rounded py-1.5 text-xs">Cancel</button>
      </div>
    </div>
  )

  const card = (m: Mapping) => {
    const v = field(m)
    const need = needsBom(m)
    return (
      <div key={m._id} className={`bg-surface rounded-lg p-3 shadow-sm border-l-4 ${m.status === 'pending' ? 'border-l-warn' : 'border-l-good'} ${need ? 'ring-2 ring-warn' : ''}`}>
        <div className="flex justify-between items-baseline">
          <p className="text-xs text-ink-faint" title={m.clientShortName ? (m.clientName ?? undefined) : undefined}>{m.clientShortName || m.clientName || m.clientGstin} · <span className="font-mono">{m.clientSku}</span></p>
          <div className="flex gap-1 items-center">
            {isDup(m) && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-bad-soft text-bad" title="Another SKU for this client has the same label and pack size — check they aren't the same product entered twice, or fix the pack size.">⚠ possible duplicate</span>}
            {m.status === 'pending'
              ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-warn-soft text-warn">NEW — confirm</span>
              : <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-good-soft text-good">confirmed</span>}
          </div>
        </div>
        <input className={`${inp} w-full mt-2`} value={v.productLabel ?? ''} onChange={e => edit(m._id, { productLabel: e.target.value })} placeholder="Product label" />
        <input className={`${inp} w-full mt-2`} value={v.shortLabel ?? ''} onChange={e => edit(m._id, { shortLabel: e.target.value })} placeholder="Short label for task cards (e.g. Sharb 1kg)" />
        <div className="mt-2">
          <OurSkuPicker className={`${inp} w-full`} value={v.ourSku ?? null} codes={codes} onChange={(code, isNew) => edit(m._id, { ourSku: code ?? '', newOurSku: isNew })} />
        </div>
        <div className="grid grid-cols-2 gap-2 mt-2">
          <select className={inp} value={v.grainVariety ?? ''} onChange={e => edit(m._id, { grainVariety: e.target.value || null })}
            title="The material this SKU is made from. In-house = a milled product (Product Config); repack = a bulk/intermediate material; outsourced = none (drawn from finished-goods at dispatch).">
            {varietyOptions(v.grainVariety, v.productionMode)}
          </select>
          <input className={inp} type="number" value={v.packSizeGrams ?? ''} onChange={e => edit(m._id, { packSizeGrams: Number(e.target.value) })} placeholder="pack size (g)" />
          <select className={inp} value={v.productionMode} onChange={e => edit(m._id, { productionMode: e.target.value as Mapping['productionMode'] })}>
            {MODES.map(md => <option key={md} value={md}>{MODE_LABEL[md]}</option>)}
          </select>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <label className="inline-flex items-center gap-1.5 text-ink-soft" title="Packed from film rolls on the FFS (fully automatic). The Task Planner plans it separately, with no stickering or batch-coding.">
            <input type="checkbox" className="accent-accent" checked={!!v.onRolls} onChange={e => edit(m._id, { onRolls: e.target.checked })} /> Packed from rolls (FFS)
          </label>
          <button type="button" className="text-accent-ink underline decoration-line underline-offset-2"
            onClick={async () => {
              const who = m.clientShortName || m.clientName || m.clientGstin
              if (!window.confirm(`Mark every ${who} product as packed from rolls?`)) return
              try { await apiPost(`/sku-catalog/client/${encodeURIComponent(m.clientGstin)}/rolls`, { onRolls: true }); window.location.reload() } catch { window.alert('Could not save. Try again.') }
            }}>All {m.clientShortName || m.clientName || 'this client'}'s products on rolls</button>
        </div>
        {(() => {
          const mm = mismatches[`${m.clientGstin}::${m.clientSku}`]
          if (!mm) return null
          const key = `${m.clientGstin}::${m.clientSku}`
          return (
            <div className="mt-3 rounded-lg border border-warn bg-warn-soft px-3 py-2">
              <p className="text-[11px] text-warn font-medium">
                A live PO prices this at {inr(mm.poPrice)} — we hold {inr(mm.masterPrice)}.
                <span className="font-normal"> ({mm.difference > 0 ? '+' : ''}{inr(mm.difference)} · {mm.poNumbers.length === 1 ? mm.poNumbers[0] : `${mm.poNumbers.length} open POs`})</span>
              </p>
              <p className="text-[10px] text-ink-soft mt-0.5">The PO price is what we invoice either way — this is about what we hold here.</p>
              <div className="flex gap-2 mt-1.5">
                <button disabled={priceBusy === key} onClick={() => settlePrice(m, 'accept_po', mm.poPrice)}
                  className="text-xs bg-ink text-canvas rounded px-2 py-1 font-medium disabled:opacity-40">Use {inr(mm.poPrice)}</button>
                <button disabled={priceBusy === key} onClick={() => settlePrice(m, 'keep_master', mm.poPrice)}
                  className="text-xs border border-line rounded px-2 py-1 bg-surface disabled:opacity-40">Keep ours</button>
              </div>
            </div>
          )
        })()}
        <div className="flex items-baseline justify-between mt-3">
          <p className="text-[10px] uppercase tracking-wide text-ink-faint">Prices (₹/unit, GST-exclusive)</p>
          <button type="button" onClick={() => toggleHistory(m)} className="text-[10px] text-accent hover:underline">
            {historyFor === `${m.clientGstin}::${m.clientSku}` ? 'hide history' : 'price history'}
          </button>
        </div>
        {historyFor === `${m.clientGstin}::${m.clientSku}` && (
          <div className="mt-1 rounded border border-line-soft bg-surface-alt px-2 py-1.5">
            {history.length === 0
              ? <p className="text-[11px] text-ink-faint">No recorded price changes.</p>
              : history.map(h => (
                <p key={h._id} className="text-[11px] text-ink-soft">
                  <span className="text-ink-faint">{when(h.createdAt)}</span>{' '}
                  <b>{PRICE_LABEL[h.field]}</b> {priceVal(h.oldPrice)} → <b>{priceVal(h.newPrice)}</b>
                  {h.reason === 'po_discrepancy' ? <> · from PO{h.poNumber ? ` ${h.poNumber}` : ''}</> : null}
                </p>
              ))}
          </div>
        )}
        <div className="grid grid-cols-4 gap-2 mt-1">
          {(['nlc', 'sellingPrice', 'mrp'] as const).map(k => (
            <label key={k} className="flex flex-col">
              <span className="text-[10px] text-ink-soft mb-0.5">{PRICE_LABEL[k]}</span>
              <input className={inp} type="number" min="0" value={v[k] ?? ''}
                onChange={e => edit(m._id, { [k]: e.target.value === '' ? null : Number(e.target.value) })} placeholder="—" />
            </label>
          ))}
          <label className="flex flex-col">
            <span className="text-[10px] text-ink-soft mb-0.5">GST %</span>
            <input className={inp} type="number" min="0" max="100" value={v.gstRate ?? ''}
              onChange={e => edit(m._id, { gstRate: e.target.value === '' ? null : Number(e.target.value) })} placeholder="5" />
          </label>
          <label className="flex flex-col">
            <span className="text-[10px] text-ink-soft mb-0.5">NOICE code</span>
            <input className={inp} value={v.noiceSkuCode ?? ''}
              onChange={e => edit(m._id, { noiceSkuCode: e.target.value || null })} placeholder="e.g. 01" />
          </label>
        </div>

        {/* Packing BOM — which materials this SKU consumes + qty per unit. Drives stock auto-deduction. */}
        <div className="mt-3 border-t pt-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase tracking-wide text-ink-faint">Packing BOM</span>
            {need
              ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-warn-soft text-warn">⚠ NEEDS BOM</span>
              : hasBom(m)
                ? <span className="text-[11px] text-ink-soft">{bomCount[m.clientSku]} material{bomCount[m.clientSku] === 1 ? '' : 's'}</span>
                : <span className="text-[11px] text-ink-faint">not packed in-house</span>}
            {openBomSku !== m.clientSku && (m.productionMode !== 'outsourced' || hasBom(m)) && (
              <button onClick={() => openBom(m.clientSku)} className="text-xs text-accent">
                {hasBom(m) ? 'Edit' : 'Add BOM'}</button>
            )}
          </div>
          {openBomSku === m.clientSku && bomEditor(m.clientSku)}
        </div>

        <div className="flex gap-2 mt-3 items-center">
          <button onClick={() => save(m)} disabled={!draft[m._id] || busy?.id === m._id} className="text-xs text-accent disabled:opacity-40">
            {busy?.id === m._id && busy.action === 'save' ? 'Saving…' : 'Save'}</button>
          {savedId === m._id && !busy && <span className="text-xs text-good">✓ Saved</span>}
          <button onClick={() => del(m)} className={`text-xs text-bad ${m.status === 'pending' ? '' : 'ml-auto'}`}>Delete</button>
          {m.status === 'pending' && (
            <button onClick={() => confirm(m)} disabled={busy?.id === m._id}
              className="ml-auto text-xs font-semibold text-white bg-good rounded px-3 py-1 disabled:opacity-50">
              {busy?.id === m._id && busy.action === 'confirm' ? 'Confirming…' : 'Confirm'}</button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className={`min-h-screen bg-surface-alt p-4 mx-auto space-y-3 ${view === 'table' ? 'max-w-[1700px]' : 'max-w-md'}`}>
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">SKU Catalog</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-ink-soft">← Admin</button>
      </div>
      <div className="flex items-center gap-1 text-xs" role="tablist" aria-label="View">
        {(['table', 'cards'] as const).map(v => (
          <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => pickView(v)}
            className={`rounded-full border px-3 py-1 font-semibold ${view === v ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line bg-surface text-ink-soft'}`}>
            {v === 'table' ? 'Table' : 'Cards'}</button>
        ))}
        <span className="ml-2 text-ink-faint">{view === 'table' ? 'Price history, PO-price checks and confirming a new SKU are on Cards.' : 'Table: every field in a spreadsheet, with CSV download and bulk edit.'}</span>
      </div>
      {err && <p className="text-xs text-bad">{err}</p>}

      {!adding
        ? <button onClick={() => { setAdding(true); setErr(null) }} className="w-full border border-dashed border-line rounded-lg py-2 text-sm text-ink-soft hover:bg-surface-alt">+ Add SKU manually</button>
        : (
          <div className="bg-surface rounded-lg p-3 shadow-sm space-y-2 border-l-4 border-l-accent">
            <p className="text-xs font-medium text-ink-soft">New finished-goods SKU</p>
            <input className={`${inp} w-full`} value={newSku.productLabel ?? ''} onChange={nf('productLabel')} placeholder="Product label (e.g. Sharbati Atta 1kg)" />
            <OurSkuPicker className={`${inp} w-full`} value={newSku.ourSku || null} codes={codes} onChange={(code, isNew) => setNewSku(s => ({ ...s, ourSku: code ?? '', newOurSku: isNew ? '1' : '' }))} />
            <div className="grid grid-cols-2 gap-2">
              <label className="text-[11px] text-ink-soft flex flex-col">{varietyLabel(newSku.productionMode)}
                <select className={inp} value={newSku.grainVariety ?? ''} onChange={nf('grainVariety')}>{varietyOptions(newSku.grainVariety, newSku.productionMode)}</select></label>
              <label className="text-[11px] text-ink-soft flex flex-col">Pack size (g)
                <input className={inp} type="number" value={newSku.packSizeGrams ?? ''} onChange={nf('packSizeGrams')} placeholder="e.g. 1000" /></label>
            </div>
            <p className="text-[10px] text-ink-faint">The material this SKU is made from. <b>In-house</b> lists milled products (Product Config); <b>we pack it</b> lists bulk/intermediate materials (received via Ingest Intermediate Goods); <b>dispatch only</b> needs none. This is what its stock deducts from when packed.</p>
            <select className={`${inp} w-full`} value={newSku.productionMode ?? 'in_house'} onChange={nf('productionMode')}>
              {MODES.map(md => <option key={md} value={md}>{MODE_LABEL[md]}</option>)}
            </select>
            <p className="text-[10px] uppercase tracking-wide text-ink-faint pt-1">Client (optional — leave blank for a house/own-brand SKU)</p>
            <div className="grid grid-cols-2 gap-2">
              <input className={inp} value={newSku.clientName ?? ''} onChange={nf('clientName')} placeholder="Client name" />
              <input className={inp} value={newSku.clientSku ?? ''} onChange={nf('clientSku')} placeholder="Client's SKU code" />
            </div>
            <input className={`${inp} w-full`} value={newSku.clientGstin ?? ''} onChange={nf('clientGstin')} placeholder="Client GSTIN (optional)" />
            <div className="grid grid-cols-2 gap-2 pt-1">
              <button onClick={createSku} disabled={addBusy} className="bg-accent text-white rounded py-1.5 text-xs font-semibold disabled:opacity-40">{addBusy ? 'Adding…' : 'Add SKU'}</button>
              <button onClick={() => { setAdding(false); setNewSku({}); setErr(null) }} className="border rounded py-1.5 text-xs">Cancel</button>
            </div>
            <p className="text-[10px] text-ink-faint">Prices &amp; packing BOM can be set on the card after it's created.</p>
          </div>
        )}
      {missingBom > 0 && (
        <div className="bg-warn-soft border border-warn rounded-lg px-3 py-2 text-xs text-warn">
          ⚠ <b>{missingBom}</b> SKU{missingBom === 1 ? '' : 's'} need a packing BOM — without one, packing materials won't deduct from stock. {view === 'table' ? 'Sort the Packing BOM column to find them, then use Add BOM on the row.' : 'Look for the highlighted cards below.'}
        </div>
      )}
      {items.length === 0 && <p className="text-sm text-ink-faint">No SKU mappings yet — add one above, or they appear as Sales Orders are ingested.</p>}
      {view === 'table' && items.length > 0 && <BomCsv skus={items} materials={materials} onDone={load} />}
      {view === 'table' && items.length > 0 && (
        <RecordGrid<Mapping> rows={items} cols={cols} nameOf={m => `${m.productLabel}${m.clientSku ? ` (${m.clientSku})` : ''}`} noun="SKU" csvName="sku-catalog"
          patch={async (id, body) => {
            // "＋ Add a new code…" in the table: ask for the code here, as the card's picker does with its text box.
            if (body.ourSku === NEW_OUR_SKU) {
              const code = (window.prompt('New Our SKU code (letters, digits and single dashes, e.g. MS-BAJRA-1KG). Check the list first: only add a code for a genuinely new product.') ?? '').toUpperCase().replace(/\s+/g, '')
              if (!code) throw new Error('No code entered.')
              if (!/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(code)) throw new Error('Our SKU codes are letters, digits and single dashes, e.g. MS-BAJRA-1KG.')
              await apiPatch(`/sku-catalog/${id}`, { ...body, ourSku: code, newOurSku: true })
              await load()
              return
            }
            return apiPatch(`/sku-catalog/${id}`, body)
          }}
          onSaved={(id, ch) => ch.ourSku === NEW_OUR_SKU ? undefined : setItems(xs => xs.map(x => (x._id === id ? { ...x, ...ch, ...('onRolls' in ch ? { onRolls: ch.onRolls === 'true' || ch.onRolls === true } : {}) } as Mapping : x)))}
          actions={m => (
            <span className="inline-flex items-center gap-3">
              {m.productionMode !== 'outsourced' && (
                <button type="button" onClick={() => (openBomSku === m.clientSku ? closeBom() : void openBom(m.clientSku))}
                  className={`text-xs font-semibold ${hasBom(m) ? 'text-accent' : 'text-warn'}`}>
                  {openBomSku === m.clientSku ? 'Close BOM' : hasBom(m) ? 'Edit BOM' : 'Add BOM'}</button>
              )}
              <button type="button" onClick={() => void del(m)} className="text-xs text-bad opacity-60 hover:opacity-100">Delete</button>
            </span>
          )}
          expanded={m => (openBomSku === m.clientSku ? <div className="max-w-xl"><p className="text-xs font-semibold">Packing BOM — {m.productLabel}</p>{bomEditor(m.clientSku)}</div> : null)} />
      )}
      {view === 'cards' && <>
        {pending.length > 0 && <p className="text-xs font-medium text-warn uppercase tracking-wide">Needs confirmation ({pending.length})</p>}
        {pending.map(card)}
        {confirmed.length > 0 && <p className="text-xs font-medium text-ink-faint uppercase tracking-wide pt-2">Confirmed ({confirmed.length})</p>}
        {confirmed.map(card)}
      </>}
    </div>
  )
}
