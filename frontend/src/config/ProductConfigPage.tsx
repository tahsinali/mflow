import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiDelete } from '../api/client'
import PsdSpecEditor from './PsdSpecEditor'
import { toParts, toFraction, isFull, totalText } from './recipeParts'
import RecipesGrid from './RecipesGrid'
import type { PsdSpec } from '../tasks/fields/psdFields'

interface BlendRecipeRow { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number; process?: boolean }

interface Cfg {
  _id: string
  productKey: string
  kgPerDrum: number
  minStockKg?: number
  yieldPct?: number
  shelfLifeDays?: number
  updatedBy: string
  psdSpec?: PsdSpec
  lotSizeDrums?: number
  machineFilled?: boolean
  needsReview?: boolean
  rawMaterialId?: string
  milledRecipe?: { rawMaterialId: string; fraction: number }[]
  productType?: 'milled' | 'blend'
  blendRecipe?: BlendRecipeRow[]
}
interface RawMaterial { _id: string; name: string; varietyKey: string; category?: string }

type MappingMode = 'none' | 'single' | 'blend'
interface BlendRow { id: number; rawMaterialId: string; fraction: number | '' }

let blendRowSeq = 0
const nextRowId = () => ++blendRowSeq

interface MappingEditor {
  productKey: string
  mode: MappingMode
  singleId: string
  blendRows: BlendRow[]
  saving: boolean
  error: string | null
}

function initEditor(cfg: Cfg): MappingEditor {
  let mode: MappingMode = 'none'
  let singleId = ''
  let blendRows: BlendRow[] = [{ id: nextRowId(), rawMaterialId: '', fraction: '' }]

  if (cfg.milledRecipe && cfg.milledRecipe.length > 0) {
    mode = 'blend'
    blendRows = cfg.milledRecipe.map(r => ({ id: nextRowId(), rawMaterialId: r.rawMaterialId, fraction: toParts(r.fraction) }))   // parts of 100 while editing
  } else if (cfg.rawMaterialId) {
    mode = 'single'
    singleId = cfg.rawMaterialId
  }

  return { productKey: cfg.productKey, mode, singleId, blendRows, saving: false, error: null }
}

function blendSum(rows: BlendRow[]): number {
  return rows.reduce((acc, r) => acc + (r.fraction === '' ? 0 : Number(r.fraction)), 0)
}

interface BlendRecipeEditor {
  rows: BlendRecipeEditorRow[]
  saving: boolean
  error: string | null
}
interface BlendRecipeEditorRow { id: number; kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number | ''; process?: boolean }

let recipeRowSeq = 0
const nextRecipeRowId = () => ++recipeRowSeq

// Frying / process lines (frying oil, frying ghee) sit on top of the 100 and never count toward it.
function recipeSum(rows: BlendRecipeEditorRow[]): number {
  return rows.reduce((acc, r) => acc + (r.process || r.fraction === '' ? 0 : Number(r.fraction)), 0)
}

function initRecipeEditor(cfg: Cfg): BlendRecipeEditor {
  if (cfg.blendRecipe && cfg.blendRecipe.length > 0) {
    return {
      rows: cfg.blendRecipe.map(r => ({ id: nextRecipeRowId(), kind: r.kind, ref: r.ref, fraction: toParts(r.fraction), process: r.process || undefined })),   // parts of 100 while editing
      saving: false,
      error: null,
    }
  }
  return {
    rows: [{ id: nextRecipeRowId(), kind: 'grain', ref: '', fraction: '' }],
    saving: false,
    error: null,
  }
}

export default function ProductConfigPage() {
  const [configs, setConfigs] = useState<Cfg[]>([])
  const [unmatchedVarieties, setUnmatchedVarieties] = useState<string[]>([])
  const [rawMaterials, setRawMaterials] = useState<RawMaterial[]>([])
  const [productKey, setProductKey] = useState('')
  const [min, setMin] = useState<number | ''>('')
  const [yieldP, setYieldP] = useState<number | ''>('')
  const [shelf, setShelf] = useState<number | ''>('')
  const [pending, setPending] = useState<{ key: string; minStockKg: number; yieldPct: number; shelfLifeDays?: number } | null>(null)
  // Inline min-stock / yield / shelf-life editor for an already-defined config (keyed by productKey).
  const [cfgEdit, setCfgEdit] = useState<{ key: string; min: string; yieldP: string; shelf: string } | null>(null)
  const [expandedMapping, setExpandedMapping] = useState<string | null>(null)
  const [editors, setEditors] = useState<Record<string, MappingEditor>>({})
  const [expandedRecipe, setExpandedRecipe] = useState<string | null>(null)
  const [recipeEditors, setRecipeEditors] = useState<Record<string, BlendRecipeEditor>>({})
  // Products (cards: settings, PSD, mapping) or the Recipes table (every recipe, one row per ingredient).
  const [view, setView] = useState<'products' | 'recipes'>(() => { try { return localStorage.getItem('recipes.view') === 'recipes' ? 'recipes' : 'products' } catch { return 'products' } })
  const pickView = (v: 'products' | 'recipes') => { setView(v); try { localStorage.setItem('recipes.view', v) } catch { /* storage off */ } }

  const load = async () => {
    const [cfgs, unmatched, rms] = await Promise.all([
      apiGet<Cfg[]>('/product-config'),
      apiGet<{ unmatchedVarieties: string[] }>('/product-config/unmatched'),
      apiGet<{ items: RawMaterial[] }>('/raw-materials'),
    ])
    setConfigs(cfgs)
    setUnmatchedVarieties(unmatched.unmatchedVarieties)
    setRawMaterials(rms.items)
  }
  useEffect(() => { load() }, [])

  const save = async () => {
    if (!pending) return
    await apiPost(`/product-config/${pending.key}`, { minStockKg: pending.minStockKg, yieldPct: pending.yieldPct, shelfLifeDays: pending.shelfLifeDays })
    setPending(null); setProductKey(''); setMin(''); setYieldP(''); setShelf(''); load()
  }
  const saveCfgEdit = async () => {
    if (!cfgEdit) return
    await apiPost(`/product-config/${cfgEdit.key}`, {
      minStockKg: cfgEdit.min === '' ? 0 : Number(cfgEdit.min),
      yieldPct: cfgEdit.yieldP === '' ? 0.92 : Number(cfgEdit.yieldP) / 100,
      shelfLifeDays: cfgEdit.shelf === '' ? undefined : Number(cfgEdit.shelf),
    })
    setCfgEdit(null); load()
  }

  // Delete a product config. The server refuses (409 in_use) if SKU mappings/jobs reference it; we
  // surface the counts and let the user force through.
  const delConfig = async (key: string) => {
    if (!confirm(`Delete product config "${key}"?`)) return
    try {
      await apiDelete(`/product-config/${key}`); await load()
    } catch (e) {
      let body: { error?: string; refs?: { skus?: number; jobs?: number } } = {}
      try { body = JSON.parse((e as Error).message) } catch { /* non-JSON */ }
      if (body.error === 'in_use') {
        const r = body.refs ?? {}
        if (confirm(`"${key}" is used by ${r.skus ?? 0} SKU mapping(s) and ${r.jobs ?? 0} job(s). Delete the config anyway?`)) {
          try { await apiDelete(`/product-config/${key}?force=true`); await load() } catch { alert('Delete failed.') }
        }
      } else { alert('Delete failed.') }
    }
  }

  const openMappingEditor = (cfg: Cfg) => {
    setExpandedMapping(cfg.productKey)
    setEditors(prev => ({
      ...prev,
      [cfg.productKey]: initEditor(cfg),
    }))
  }

  const updateEditor = (productKey: string, patch: Partial<MappingEditor>) => {
    setEditors(prev => ({ ...prev, [productKey]: { ...prev[productKey], ...patch } }))
  }

  const saveMapping = async (ed: MappingEditor) => {
    updateEditor(ed.productKey, { saving: true, error: null })
    try {
      let body: Record<string, unknown> = {}
      if (ed.mode === 'single') {
        if (!ed.singleId) { updateEditor(ed.productKey, { saving: false, error: 'Select a raw material.' }); return }
        body = { rawMaterialId: ed.singleId }
      } else if (ed.mode === 'blend') {
        const sum = blendSum(ed.blendRows)
        if (!isFull(sum)) {
          updateEditor(ed.productKey, { saving: false, error: `The parts must add up to 100 (now ${totalText(sum)}).` })
          return
        }
        const hasEmpty = ed.blendRows.some(r => !r.rawMaterialId || r.fraction === '' || Number(r.fraction) <= 0)
        if (hasEmpty) { updateEditor(ed.productKey, { saving: false, error: 'Every row needs a material and parts above 0.' }); return }
        body = { milledRecipe: ed.blendRows.map(r => ({ rawMaterialId: r.rawMaterialId, fraction: toFraction(Number(r.fraction)) })) }
      }
      // mode === 'none' → empty body clears both
      await apiPost(`/product-config/${ed.productKey}/raw-mapping`, body)
      setExpandedMapping(null)
      await load()
    } catch {
      updateEditor(ed.productKey, { saving: false, error: 'Save failed. Check console.' })
    }
  }

  // Blend-recipe editor helpers
  const openRecipeEditor = (cfg: Cfg) => {
    setExpandedRecipe(cfg.productKey)
    setRecipeEditors(prev => ({ ...prev, [cfg.productKey]: initRecipeEditor(cfg) }))
  }

  const updateRecipeEditor = (pk: string, patch: Partial<BlendRecipeEditor>) => {
    setRecipeEditors(prev => ({ ...prev, [pk]: { ...prev[pk], ...patch } }))
  }

  const updateRecipeRow = (pk: string, rowId: number, patch: Partial<BlendRecipeEditorRow>) => {
    setRecipeEditors(prev => {
      const ed = prev[pk]
      if (!ed) return prev
      return { ...prev, [pk]: { ...ed, rows: ed.rows.map(r => r.id === rowId ? { ...r, ...patch } : r) } }
    })
  }

  const saveRecipe = async (pk: string) => {
    const ed = recipeEditors[pk]
    if (!ed) return
    updateRecipeEditor(pk, { saving: true, error: null })
    const sum = recipeSum(ed.rows)
    if (!isFull(sum)) {
      updateRecipeEditor(pk, { saving: false, error: `The parts must add up to 100 (now ${totalText(sum)}).` })
      return
    }
    const hasEmpty = ed.rows.some(r => !r.ref || r.fraction === '' || Number(r.fraction) <= 0)
    if (hasEmpty) {
      updateRecipeEditor(pk, { saving: false, error: 'Every row needs an ingredient and parts above 0.' })
      return
    }
    try {
      await apiPost(`/product-config/${pk}/blend-recipe`, {
        blendRecipe: ed.rows.map(r => ({ kind: r.kind, ref: r.ref, fraction: toFraction(Number(r.fraction)), ...(r.process && (r.kind === 'additive' || r.kind === 'repack') ? { process: true } : {}) })),
      })
      setExpandedRecipe(null)
      await load()
    } catch {
      updateRecipeEditor(pk, { saving: false, error: 'Save failed. Check console.' })
    }
  }

  // A blend "Grain" component is MILLED TO ORDER, so its ref must be a millable flour PRODUCT
  // (productKey) — that's what provisionMilling spawns a milling job for and what the flour pool is
  // keyed by. So the picker offers milled, config-backed products (single-grain via a grain-category
  // rawMaterialId, or multi-grain via milledRecipe), NOT raw grains by varietyKey — the latter saved a
  // key the milling engine can't resolve for products whose key differs from the grain's varietyKey.
  const grainMatIds = new Set(rawMaterials.filter(m => m.category === 'grain').map(m => m._id))
  const milledFlourOptions = configs.filter(cfg =>
    cfg.productType !== 'blend' &&
    ((cfg.milledRecipe && cfg.milledRecipe.length > 0) || (!!cfg.rawMaterialId && grainMatIds.has(cfg.rawMaterialId))),
  )
  // Grain rows pick a milled FLOUR by product key, which often differs from the grain's name (sattu is
  // milled from Roasted Chana), so each option also names the raw grain behind it.
  const matName = (id: string) => rawMaterials.find(m => m._id === id)?.name ?? '?'
  const flourLabel = (cfg: Cfg) => {
    const ids = cfg.milledRecipe?.length ? cfg.milledRecipe.map(r => r.rawMaterialId) : cfg.rawMaterialId ? [cfg.rawMaterialId] : []
    if (!ids.length) return cfg.productKey
    return `${cfg.productKey} (${matName(ids[0])}${ids.length > 1 ? ` + ${ids.length - 1} more` : ''})`
  }

  const viewTabs = (
    <div className="flex items-center gap-1 text-xs" role="tablist" aria-label="View">
      {(['products', 'recipes'] as const).map(v => (
        <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => pickView(v)}
          className={`rounded-full border px-3 py-1 font-semibold ${view === v ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line bg-surface text-ink-soft'}`}>
          {v === 'products' ? 'Products' : 'Recipes table'}</button>
      ))}
    </div>
  )
  if (view === 'recipes') return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-3 max-w-[1400px] mx-auto">
      <h1 className="font-semibold text-ink">Product Recipes</h1>
      <a href="/admin" className="text-sm text-accent">← System Admin</a>
      {viewTabs}
      <RecipesGrid configs={configs} materials={rawMaterials} onSaved={load}
        flourOptions={milledFlourOptions.map(cfg => ({ v: cfg.productKey, label: flourLabel(cfg) }))} />
    </div>
  )

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-ink">Product Recipes</h1>
      <a href="/admin" className="text-sm text-accent">← System Admin</a>
      {viewTabs}

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
        <input value={productKey} onChange={e => setProductKey(e.target.value)} placeholder="Intermediate goods (e.g. ragi)"
          className="w-full border border-line rounded-lg px-3 py-2 text-sm" />
        <input type="number" min={0} value={min} onChange={e => setMin(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="min stock (kg) — safety floor for shortfall alerts" className="w-full border border-line rounded-lg px-3 py-2 text-sm" />
        <input type="number" min={1} max={100} value={yieldP} onChange={e => setYieldP(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="extraction yield % (default 92) — grain load = flour ÷ yield" className="w-full border border-line rounded-lg px-3 py-2 text-sm" />
        <input type="number" min={1} value={shelf} onChange={e => setShelf(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="shelf life (days) — flour expiry = made date + shelf life (blank = none)" className="w-full border border-line rounded-lg px-3 py-2 text-sm" />
        <button onClick={() => productKey && setPending({ key: productKey, minStockKg: min === '' ? 0 : Number(min), yieldPct: yieldP === '' ? 0.92 : Number(yieldP) / 100, shelfLifeDays: shelf === '' ? undefined : Number(shelf) })}
          className="w-full bg-accent text-white rounded-lg py-2 text-sm font-medium">Save change</button>
        {pending && (
          <div className="bg-warn-soft border border-warn rounded-lg p-3 text-sm">
            <p className="text-warn">Set {pending.key} → min {pending.minStockKg} kg, yield {Math.round(pending.yieldPct * 100)}%{pending.shelfLifeDays != null && `, shelf ${pending.shelfLifeDays}d`}? Affects stock alerts and grain load targets.</p>
            <div className="grid grid-cols-2 gap-2 mt-2">
              <button onClick={save} className="bg-warn text-white rounded-lg py-2 text-sm">Yes, change it</button>
              <button onClick={() => setPending(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
            </div>
          </div>
        )}
      </div>

      <div className="bg-surface rounded-lg p-4 shadow-sm">
        <p className="text-xs font-medium text-ink-soft mb-2">Configured products</p>
        {configs.map(c => {
          const isUnmatched = unmatchedVarieties.includes(c.productKey)
          const isBlend = c.productType === 'blend'
          const isExpanded = expandedMapping === c.productKey
          const isRecipeExpanded = expandedRecipe === c.productKey
          const ed = editors[c.productKey]
          const recipeEd = recipeEditors[c.productKey]

          return (
            <div key={c._id} className="py-2 text-sm border-t first:border-t-0">
              <div className="flex justify-between items-center">
                <span>
                  {c.productKey} · min {c.minStockKg ?? 0} kg · yield {Math.round((c.yieldPct ?? 0.92) * 100)}%{c.shelfLifeDays != null && ` · shelf ${c.shelfLifeDays}d`}
                  {c.needsReview && (
                    <span className="ml-2 inline-block rounded bg-warn-soft text-warn text-[10px] font-medium px-1.5 py-0.5 align-middle">
                      Needs review
                    </span>
                  )}
                </span>
                <span className="flex gap-2 shrink-0">
                  <button onClick={() => setCfgEdit({ key: c.productKey, min: String(c.minStockKg ?? 0), yieldP: String(Math.round((c.yieldPct ?? 0.92) * 100)), shelf: c.shelfLifeDays != null ? String(c.shelfLifeDays) : '' })} className="text-xs text-accent">Edit</button>
                  <button onClick={() => delConfig(c.productKey)} className="text-xs text-bad">delete</button>
                </span>
              </div>

              {/* Inline edit: min stock + yield for an existing config */}
              {cfgEdit?.key === c.productKey && (
                <div className="mt-2 bg-surface-alt border border-line rounded-lg p-3 space-y-2">
                  <p className="text-xs font-medium text-ink-soft">Edit {c.productKey}</p>
                  <label className="block text-xs text-ink-soft">Min stock (kg) — safety floor for shortfall alerts
                    <input type="number" min={0} value={cfgEdit.min}
                      onChange={e => setCfgEdit({ ...cfgEdit, min: e.target.value })}
                      className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm" />
                  </label>
                  <label className="block text-xs text-ink-soft">Extraction yield % (grain load = flour ÷ yield)
                    <input type="number" min={1} max={100} value={cfgEdit.yieldP}
                      onChange={e => setCfgEdit({ ...cfgEdit, yieldP: e.target.value })}
                      className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm" />
                  </label>
                  <label className="block text-xs text-ink-soft">Shelf life (days) — flour expiry = made date + shelf life (blank = none)
                    <input type="number" min={1} value={cfgEdit.shelf} placeholder="none"
                      onChange={e => setCfgEdit({ ...cfgEdit, shelf: e.target.value })}
                      className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm" />
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button onClick={saveCfgEdit} className="bg-accent text-white rounded-lg py-1.5 text-xs">Save</button>
                    <button onClick={() => setCfgEdit(null)} className="border rounded-lg py-1.5 text-xs">Cancel</button>
                  </div>
                </div>
              )}

              {/* Product-type toggle: Milled vs Blend */}
              <div className="mt-1.5 flex gap-1 items-center">
                <span className="text-xs text-ink-soft mr-1">Type:</span>
                <button
                  onClick={() => { if (!isBlend) setExpandedRecipe(null) }}
                  disabled={isBlend}
                  title={isBlend ? 'Already assembled — to go back to milled, delete and re-create' : undefined}
                  className={`px-2 py-0.5 rounded text-xs font-medium ${isBlend ? 'bg-surface border border-line text-ink-faint cursor-not-allowed opacity-50' : !isRecipeExpanded ? 'bg-accent text-white' : 'bg-surface border border-line text-ink-soft'}`}
                >
                  Milled
                </button>
                <button
                  onClick={() => {
                    if (!isBlend) {
                      // expand recipe editor to start setting up blend
                      openRecipeEditor(c)
                      setExpandedMapping(null)
                    }
                  }}
                  className={`px-2 py-0.5 rounded text-xs font-medium ${isBlend || isRecipeExpanded ? 'bg-accent text-white' : 'bg-surface border border-line text-ink-soft'}`}
                >
                  Assembled
                </button>
              </div>

              {/* WS-6 21b: machine-filled toggle — drives the fill task's method (routes machine vs manual fillers) */}
              <label className="mt-1 flex items-center gap-1.5 text-xs text-ink-soft w-fit cursor-pointer">
                <input type="checkbox" checked={!!c.machineFilled}
                  onChange={async e => { await apiPost(`/product-config/${c.productKey}/machine-filled`, { machineFilled: e.target.checked }); await load() }} />
                Machine-filled (else manual)
              </label>

              {/* Blend product: blend-recipe editor */}
              {isBlend && (
                <div className="mt-1 flex items-center gap-2 flex-wrap">
                  {c.blendRecipe && c.blendRecipe.length > 0 && (
                    <span className="text-xs text-ink-soft">
                      Recipe: {c.blendRecipe.map(r => `${r.kind === 'additive' || r.kind === 'repack' ? (rawMaterials.find(m => m._id === r.ref)?.name ?? r.ref) : r.ref} (${toParts(r.fraction)}${r.process ? ', frying' : ''})`).join(', ')}
                    </span>
                  )}
                  <button
                    onClick={() => isRecipeExpanded ? setExpandedRecipe(null) : openRecipeEditor(c)}
                    className="text-xs text-accent ml-auto"
                  >
                    {isRecipeExpanded ? 'close' : 'set recipe'}
                  </button>
                </div>
              )}

              {/* Blend-recipe inline editor */}
              {isRecipeExpanded && recipeEd && (
                <div className="mt-2 bg-surface-alt border border-line rounded-lg p-3 space-y-2">
                  <p className="text-xs font-medium text-ink-soft">Assembled recipe components — grains milled to order, additives drawn from lots</p>
                  <div className="space-y-1">
                    {recipeEd.rows.map(row => (
                      <div key={row.id} className="flex gap-1 items-center">
                        {/* Kind select */}
                        <select
                          value={row.kind}
                          onChange={e => updateRecipeRow(c.productKey, row.id, { kind: e.target.value as 'grain' | 'repack' | 'additive', ref: '', ...(e.target.value === 'grain' ? { process: undefined } : {}) })}
                          className="w-36 border border-line rounded-lg px-2 py-1.5 text-xs bg-surface shrink-0"
                        >
                          <option value="grain">Grain</option>
                          <option value="repack">Repack item</option>
                          <option value="additive">Additive</option>
                        </select>
                        {/* Ref select */}
                        <select
                          value={row.ref}
                          onChange={e => updateRecipeRow(c.productKey, row.id, { ref: e.target.value })}
                          className="flex-1 border border-line rounded-lg px-2 py-1.5 text-xs bg-surface"
                        >
                          <option value="">Select…</option>
                          {row.kind === 'grain'
                            ? milledFlourOptions.filter(cfg => cfg.productKey !== c.productKey).map(cfg => (
                                <option key={cfg._id} value={cfg.productKey}>{flourLabel(cfg)}</option>
                              ))
                            : row.kind === 'repack'
                              ? rawMaterials
                                  .filter(m => m.category === 'other')
                                  .map(m => (
                                    <option key={m._id} value={m._id}>{m.name}</option>
                                  ))
                              : rawMaterials
                                  .filter(m => m.category === 'additive')
                                  .map(m => (
                                    <option key={m._id} value={m._id}>{m.name}</option>
                                  ))
                          }
                        </select>
                        {/* Fraction */}
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step="any"
                          value={row.fraction}
                          onChange={e => updateRecipeRow(c.productKey, row.id, { fraction: e.target.value === '' ? '' : Number(e.target.value) })}
                          placeholder="parts" title="Parts of 100"
                          className="w-20 border border-line rounded-lg px-2 py-1.5 text-xs"
                        />
                        {(row.kind === 'additive' || row.kind === 'repack') && (
                          <label className="flex items-center gap-1 text-[11px] text-ink-soft shrink-0" title="Used up in making (frying oil/ghee) — on top of the 100">
                            <input type="checkbox" checked={!!row.process} onChange={e => updateRecipeRow(c.productKey, row.id, { process: e.target.checked || undefined })} />
                            frying
                          </label>
                        )}
                        <button
                          onClick={() => {
                            const rows = recipeEd.rows.filter(r => r.id !== row.id)
                            updateRecipeEditor(c.productKey, { rows: rows.length ? rows : [{ id: nextRecipeRowId(), kind: 'grain', ref: '', fraction: '' }] })
                          }}
                          className="text-bad text-xs px-1"
                          aria-label="Remove row"
                        >✕</button>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center justify-between">
                    <button
                      onClick={() => updateRecipeEditor(c.productKey, { rows: [...recipeEd.rows, { id: nextRecipeRowId(), kind: 'grain', ref: '', fraction: '' }] })}
                      className="text-xs text-accent"
                    >+ add row</button>
                    <span className={`text-xs font-medium ${isFull(recipeSum(recipeEd.rows)) ? 'text-good' : 'text-warn'}`}>
                      {totalText(recipeSum(recipeEd.rows))}
                    </span>
                  </div>
                  {recipeEd.error && <p className="text-xs text-bad">{recipeEd.error}</p>}
                  <div className="flex gap-2">
                    <button
                      onClick={() => saveRecipe(c.productKey)}
                      disabled={recipeEd.saving}
                      className="flex-1 bg-accent text-white rounded-lg py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      {recipeEd.saving ? 'Saving…' : 'Save recipe'}
                    </button>
                    <button
                      onClick={() => setExpandedRecipe(null)}
                      className="px-3 border border-line rounded-lg py-1.5 text-xs"
                    >Cancel</button>
                  </div>
                </div>
              )}

              {/* Raw material mapping summary + unmatched warning (milled only; hidden while converting to Assembled) */}
              {!isBlend && !isRecipeExpanded && (
              <div className="mt-1 flex items-center gap-2 flex-wrap">
                {c.rawMaterialId && !c.milledRecipe?.length && (
                  <span className="text-xs text-ink-soft">
                    Raw: {rawMaterials.find(m => m._id === c.rawMaterialId)?.name ?? c.rawMaterialId}
                  </span>
                )}
                {c.milledRecipe && c.milledRecipe.length > 0 && (
                  <span className="text-xs text-ink-soft">
                    Blend: {c.milledRecipe.map(r => {
                      const mat = rawMaterials.find(m => m._id === r.rawMaterialId)
                      return `${mat?.name ?? r.rawMaterialId} (${toParts(r.fraction)})`
                    }).join(', ')}
                  </span>
                )}
                {isUnmatched && (
                  <span className="inline-block rounded bg-warn-soft text-warn text-[10px] font-medium px-1.5 py-0.5">
                    No raw material mapped — milling won't deduct stock
                  </span>
                )}
                <button
                  onClick={() => isExpanded ? setExpandedMapping(null) : openMappingEditor(c)}
                  className="text-xs text-accent ml-auto"
                >
                  {isExpanded ? 'close' : 'set mapping'}
                </button>
              </div>
              )}

              {/* Inline mapping editor (milled only) */}
              {!isBlend && isExpanded && ed && (
                <div className="mt-2 bg-surface-alt border border-line rounded-lg p-3 space-y-2">
                  {/* Mode toggle */}
                  <div className="flex gap-1">
                    {(['none', 'single', 'blend'] as MappingMode[]).map(m => (
                      <button
                        key={m}
                        onClick={() => updateEditor(c.productKey, { mode: m, error: null })}
                        className={`px-2 py-1 rounded text-xs font-medium capitalize ${ed.mode === m ? 'bg-accent text-white' : 'bg-surface border border-line text-ink-soft'}`}
                      >
                        {m === 'none' ? 'None (clear)' : m === 'single' ? 'Single' : 'Blend'}
                      </button>
                    ))}
                  </div>

                  {/* Single mode */}
                  {ed.mode === 'single' && (
                    <select
                      value={ed.singleId}
                      onChange={e => updateEditor(c.productKey, { singleId: e.target.value })}
                      className="w-full border border-line rounded-lg px-3 py-2 text-sm bg-surface"
                    >
                      <option value="">Select raw material…</option>
                      {rawMaterials.map(m => (
                        <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>
                      ))}
                    </select>
                  )}

                  {/* Blend mode */}
                  {ed.mode === 'blend' && (
                    <div className="space-y-1">
                      {ed.blendRows.map((row) => (
                        <div key={row.id} className="flex gap-1 items-center">
                          <select
                            value={row.rawMaterialId}
                            onChange={e => {
                              const rows = ed.blendRows.map(r => r.id === row.id ? { ...r, rawMaterialId: e.target.value } : r)
                              updateEditor(c.productKey, { blendRows: rows })
                            }}
                            className="flex-1 border border-line rounded-lg px-2 py-1.5 text-xs bg-surface"
                          >
                            <option value="">Select…</option>
                            {rawMaterials.map(m => (
                              <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            step="any"
                            value={row.fraction}
                            onChange={e => {
                              const rows = ed.blendRows.map(r => r.id === row.id ? { ...r, fraction: (e.target.value === '' ? '' : Number(e.target.value)) as number | '' } : r)
                              updateEditor(c.productKey, { blendRows: rows })
                            }}
                            placeholder="parts" title="Parts of 100"
                            className="w-20 border border-line rounded-lg px-2 py-1.5 text-xs"
                          />
                          <button
                            onClick={() => {
                              const rows = ed.blendRows.filter(r => r.id !== row.id)
                              updateEditor(c.productKey, { blendRows: rows.length ? rows : [{ id: nextRowId(), rawMaterialId: '', fraction: '' }] })
                            }}
                            className="text-bad text-xs px-1"
                            aria-label="Remove row"
                          >✕</button>
                        </div>
                      ))}
                      <div className="flex items-center justify-between">
                        <button
                          onClick={() => updateEditor(c.productKey, { blendRows: [...ed.blendRows, { id: nextRowId(), rawMaterialId: '', fraction: '' }] })}
                          className="text-xs text-accent"
                        >+ add row</button>
                        <span className={`text-xs font-medium ${isFull(blendSum(ed.blendRows)) ? 'text-good' : 'text-warn'}`}>
                          {totalText(blendSum(ed.blendRows))}
                        </span>
                      </div>
                    </div>
                  )}

                  {ed.error && <p className="text-xs text-bad">{ed.error}</p>}

                  <div className="flex gap-2">
                    <button
                      onClick={() => saveMapping(ed)}
                      disabled={ed.saving}
                      className="flex-1 bg-accent text-white rounded-lg py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      {ed.saving ? 'Saving…' : 'Save mapping'}
                    </button>
                    <button
                      onClick={() => setExpandedMapping(null)}
                      className="px-3 border border-line rounded-lg py-1.5 text-xs"
                    >Cancel</button>
                  </div>
                </div>
              )}

              {c.psdSpec && <div><PsdSpecEditor productKey={c.productKey} spec={c.psdSpec} onSaved={load} /></div>}
            </div>
          )
        })}
        {configs.length === 0 && <p className="text-sm text-ink-faint">None yet.</p>}
      </div>
    </div>
  )
}
