import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiPut, apiDelete } from '../api/client'
import { MaterialCombobox } from '../materials/MaterialCombobox'

interface Mapping {
  _id: string
  clientName?: string
  clientShortName?: string | null
  clientGstin: string
  clientSku: string
  ourSku?: string | null
  grainVariety: string | null
  productLabel: string
  shortLabel?: string
  packSizeGrams?: number
  packForm: 'pouch' | 'jar' | 'carton'
  productionMode: 'in_house' | 'outsourced' | 'repack'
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

// Friendly text for the BOM-save guard codes the backend can return.
const bomErrText = (raw: string): string => {
  let code = ''
  try { code = JSON.parse(raw)?.error ?? '' } catch { /* non-JSON */ }
  if (code === 'ambiguous_packaging_mode')
    return 'A BOM must use EITHER labels + a blank container (pouch/jar), OR a printed pouch — not both, and not neither.'
  return "Couldn't save the BOM — check the connection."
}

export default function SkuCatalogPage() {
  const nav = useNavigate()
  const [items, setItems] = useState<Mapping[]>([])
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
  const nf = (k: string) => (e: { target: { value: string } }) => setNewSku(s => ({ ...s, [k]: e.target.value }))

  // BOM editor (one open at a time, keyed by the card's clientSku)
  const [openBomSku, setOpenBomSku] = useState<string | null>(null)
  const [bomLines, setBomLines] = useState<BomLine[]>([])
  const [bomErr, setBomErr] = useState<string | null>(null)
  const [bomSaving, setBomSaving] = useState(false)

  const load = async () => {
    const [cat, mat, boms, cfgs, raws] = await Promise.all([
      apiGet<Mapping[]>('/sku-catalog'),
      apiGet<{ items: Material[] }>('/materials'),
      apiGet<{ items: { productSku: string; lineCount: number }[] }>('/materials/boms'),
      apiGet<{ productKey: string }[]>('/product-config'),
      apiGet<{ items: { varietyKey: string; category: string }[] }>('/raw-materials'),
    ])
    setItems(cat)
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
    mode === 'repack' ? 'Bulk material' : mode === 'outsourced' ? 'Material (n/a for outsourced)' : 'Grain variety'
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

  const save = async (m: Mapping) => {
    const d = draft[m._id]; if (!d) return
    setBusy({ id: m._id, action: 'save' }); setSavedId(null); setErr(null)
    try {
      await apiPatch(`/sku-catalog/${m._id}`, d); await load()
      setSavedId(m._id)
    } catch {
      setErr(`Couldn't save ${m.clientSku} — check the backend connection.`)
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
    } catch {
      setErr(`Couldn't confirm ${m.clientSku} — check the backend connection.`)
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
      productLabel, ourSku: ourSku || undefined, clientSku: clientSku || undefined,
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
      setErr(code === 'duplicate_sku' ? 'A SKU with that client + code already exists.' : "Couldn't create the SKU — check the connection.")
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

  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'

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
    <div className="mt-2 space-y-2 bg-gray-50 rounded-lg p-2">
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
          <button onClick={() => removeBomLine(i)} className="text-red-500 text-xs font-bold px-1" aria-label="Remove line">✕</button>
        </div>
      ))}
      <button onClick={addBomLine} className="text-xs text-blue-600">+ Add material</button>
      <p className="text-[10px] text-gray-400">qty = pieces per unit packed. Sticker mode = labels + a blank pouch/jar; printed-pouch mode = a printed pouch (no labels).</p>
      {bomErr && <p className="text-[11px] text-red-600">{bomErr}</p>}
      <div className="grid grid-cols-2 gap-2">
        <button onClick={() => saveBom(sku)} disabled={bomSaving} className="bg-blue-600 text-white rounded py-1.5 text-xs disabled:opacity-40">
          {bomSaving ? 'Saving…' : 'Save BOM'}</button>
        <button onClick={closeBom} className="border rounded py-1.5 text-xs">Cancel</button>
      </div>
    </div>
  )

  const card = (m: Mapping) => {
    const v = field(m)
    const need = needsBom(m)
    return (
      <div key={m._id} className={`bg-white rounded-lg p-3 shadow-sm border-l-4 ${m.status === 'pending' ? 'border-l-amber-400' : 'border-l-green-500'} ${need ? 'ring-2 ring-amber-300' : ''}`}>
        <div className="flex justify-between items-baseline">
          <p className="text-xs text-gray-400" title={m.clientShortName ? (m.clientName ?? undefined) : undefined}>{m.clientShortName || m.clientName || m.clientGstin} · <span className="font-mono">{m.clientSku}</span></p>
          <div className="flex gap-1 items-center">
            {isDup(m) && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700" title="Another SKU for this client has the same label and pack size — check they aren't the same product entered twice, or fix the pack size.">⚠ possible duplicate</span>}
            {m.status === 'pending'
              ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">NEW — confirm</span>
              : <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-100 text-green-700">confirmed</span>}
          </div>
        </div>
        <input className={`${inp} w-full mt-2`} value={v.productLabel ?? ''} onChange={e => edit(m._id, { productLabel: e.target.value })} placeholder="Product label" />
        <input className={`${inp} w-full mt-2`} value={v.shortLabel ?? ''} onChange={e => edit(m._id, { shortLabel: e.target.value })} placeholder="Short label for task cards (e.g. Sharb 1kg)" />
        <input className={`${inp} w-full mt-2`} value={v.ourSku ?? ''} onChange={e => edit(m._id, { ourSku: e.target.value || null })} placeholder="Our SKU code — groups own-branded sold via multiple clients (optional)" />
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
        <p className="text-[10px] uppercase tracking-wide text-gray-400 mt-3">Prices (₹/unit, GST-exclusive)</p>
        <div className="grid grid-cols-4 gap-2 mt-1">
          {(['nlc', 'sellingPrice', 'mrp'] as const).map(k => (
            <label key={k} className="flex flex-col">
              <span className="text-[10px] text-gray-500 mb-0.5">{PRICE_LABEL[k]}</span>
              <input className={inp} type="number" min="0" value={v[k] ?? ''}
                onChange={e => edit(m._id, { [k]: e.target.value === '' ? null : Number(e.target.value) })} placeholder="—" />
            </label>
          ))}
          <label className="flex flex-col">
            <span className="text-[10px] text-gray-500 mb-0.5">GST %</span>
            <input className={inp} type="number" min="0" max="100" value={v.gstRate ?? ''}
              onChange={e => edit(m._id, { gstRate: e.target.value === '' ? null : Number(e.target.value) })} placeholder="5" />
          </label>
          <label className="flex flex-col">
            <span className="text-[10px] text-gray-500 mb-0.5">NOICE code</span>
            <input className={inp} value={v.noiceSkuCode ?? ''}
              onChange={e => edit(m._id, { noiceSkuCode: e.target.value || null })} placeholder="e.g. 01" />
          </label>
        </div>

        {/* Packing BOM — which materials this SKU consumes + qty per unit. Drives stock auto-deduction. */}
        <div className="mt-3 border-t pt-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase tracking-wide text-gray-400">Packing BOM</span>
            {need
              ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">⚠ NEEDS BOM</span>
              : hasBom(m)
                ? <span className="text-[11px] text-gray-500">{bomCount[m.clientSku]} material{bomCount[m.clientSku] === 1 ? '' : 's'}</span>
                : <span className="text-[11px] text-gray-400">not packed in-house</span>}
            {openBomSku !== m.clientSku && (m.productionMode !== 'outsourced' || hasBom(m)) && (
              <button onClick={() => openBom(m.clientSku)} className="text-xs text-blue-600">
                {hasBom(m) ? 'Edit' : 'Add BOM'}</button>
            )}
          </div>
          {openBomSku === m.clientSku && bomEditor(m.clientSku)}
        </div>

        <div className="flex gap-2 mt-3 items-center">
          <button onClick={() => save(m)} disabled={!draft[m._id] || busy?.id === m._id} className="text-xs text-blue-600 disabled:opacity-40">
            {busy?.id === m._id && busy.action === 'save' ? 'Saving…' : 'Save'}</button>
          {savedId === m._id && !busy && <span className="text-xs text-green-600">✓ Saved</span>}
          <button onClick={() => del(m)} className={`text-xs text-red-600 ${m.status === 'pending' ? '' : 'ml-auto'}`}>Delete</button>
          {m.status === 'pending' && (
            <button onClick={() => confirm(m)} disabled={busy?.id === m._id}
              className="ml-auto text-xs font-semibold text-white bg-green-600 rounded px-3 py-1 disabled:opacity-50">
              {busy?.id === m._id && busy.action === 'confirm' ? 'Confirming…' : 'Confirm'}</button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">SKU Catalog</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}

      {!adding
        ? <button onClick={() => { setAdding(true); setErr(null) }} className="w-full border border-dashed border-gray-300 rounded-lg py-2 text-sm text-gray-600 hover:bg-gray-100">+ Add SKU manually</button>
        : (
          <div className="bg-white rounded-lg p-3 shadow-sm space-y-2 border-l-4 border-l-blue-400">
            <p className="text-xs font-medium text-gray-700">New finished-goods SKU</p>
            <input className={`${inp} w-full`} value={newSku.productLabel ?? ''} onChange={nf('productLabel')} placeholder="Product label (e.g. Sharbati Atta 1kg)" />
            <input className={`${inp} w-full`} value={newSku.ourSku ?? ''} onChange={nf('ourSku')} placeholder="Our SKU code (own-brand identity)" />
            <div className="grid grid-cols-2 gap-2">
              <label className="text-[11px] text-gray-500 flex flex-col">{varietyLabel(newSku.productionMode)}
                <select className={inp} value={newSku.grainVariety ?? ''} onChange={nf('grainVariety')}>{varietyOptions(newSku.grainVariety, newSku.productionMode)}</select></label>
              <label className="text-[11px] text-gray-500 flex flex-col">Pack size (g)
                <input className={inp} type="number" value={newSku.packSizeGrams ?? ''} onChange={nf('packSizeGrams')} placeholder="e.g. 1000" /></label>
            </div>
            <p className="text-[10px] text-gray-400">The material this SKU is made from. <b>In-house</b> lists milled products (Product Config); <b>we pack it</b> lists bulk/intermediate materials (received via Ingest Intermediate Goods); <b>dispatch only</b> needs none. This is what its stock deducts from when packed.</p>
            <select className={`${inp} w-full`} value={newSku.productionMode ?? 'in_house'} onChange={nf('productionMode')}>
              {MODES.map(md => <option key={md} value={md}>{MODE_LABEL[md]}</option>)}
            </select>
            <p className="text-[10px] uppercase tracking-wide text-gray-400 pt-1">Client (optional — leave blank for a house/own-brand SKU)</p>
            <div className="grid grid-cols-2 gap-2">
              <input className={inp} value={newSku.clientName ?? ''} onChange={nf('clientName')} placeholder="Client name" />
              <input className={inp} value={newSku.clientSku ?? ''} onChange={nf('clientSku')} placeholder="Client's SKU code" />
            </div>
            <input className={`${inp} w-full`} value={newSku.clientGstin ?? ''} onChange={nf('clientGstin')} placeholder="Client GSTIN (optional)" />
            <div className="grid grid-cols-2 gap-2 pt-1">
              <button onClick={createSku} disabled={addBusy} className="bg-blue-600 text-white rounded py-1.5 text-xs font-semibold disabled:opacity-40">{addBusy ? 'Adding…' : 'Add SKU'}</button>
              <button onClick={() => { setAdding(false); setNewSku({}); setErr(null) }} className="border rounded py-1.5 text-xs">Cancel</button>
            </div>
            <p className="text-[10px] text-gray-400">Prices &amp; packing BOM can be set on the card after it's created.</p>
          </div>
        )}
      {missingBom > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-800">
          ⚠ <b>{missingBom}</b> SKU{missingBom === 1 ? '' : 's'} need a packing BOM — without one, packing materials won't deduct from stock. Look for the highlighted cards below.
        </div>
      )}
      {items.length === 0 && <p className="text-sm text-gray-400">No SKU mappings yet — add one above, or they appear as Sales Orders are ingested.</p>}
      {pending.length > 0 && <p className="text-xs font-medium text-amber-700 uppercase tracking-wide">Needs confirmation ({pending.length})</p>}
      {pending.map(card)}
      {confirmed.length > 0 && <p className="text-xs font-medium text-gray-400 uppercase tracking-wide pt-2">Confirmed ({confirmed.length})</p>}
      {confirmed.map(card)}
    </div>
  )
}
