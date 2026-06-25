import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiDelete } from '../api/client'
import PsdSpecEditor from './PsdSpecEditor'
import LotSizeEditor from './LotSizeEditor'
import type { PsdSpec } from '../tasks/fields/psdFields'

interface BlendRecipeRow { kind: 'intermediate' | 'additive'; ref: string; fraction: number }

interface Cfg {
  _id: string
  productKey: string
  kgPerDrum: number
  minStockKg?: number
  yieldPct?: number
  updatedBy: string
  psdSpec?: PsdSpec
  lotSizeDrums?: number
  machineFilled?: boolean
  needsReview?: boolean
  rawMaterialId?: string
  grainRecipe?: { rawMaterialId: string; fraction: number }[]
  productType?: 'milled' | 'blend'
  blendRecipe?: BlendRecipeRow[]
  active?: boolean
  deactivatedRefs?: { jobs: number; adjustments: number; blendUses: number }
}
interface Audit { _id: string; param?: string; oldValue: unknown; newValue: unknown; changedBy: string; createdAt: string }
interface RawMaterial { _id: string; name: string; varietyKey: string }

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

interface BlendRecipeEditor {
  rows: BlendRecipeEditorRow[]
  saving: boolean
  error: string | null
}
interface BlendRecipeEditorRow { id: number; kind: 'intermediate' | 'additive'; ref: string; fraction: number | '' }

let recipeRowSeq = 0
const nextRecipeRowId = () => ++recipeRowSeq

function initEditor(cfg: Cfg): MappingEditor {
  let mode: MappingMode = 'none'
  let singleId = ''
  let blendRows: BlendRow[] = [{ id: nextRowId(), rawMaterialId: '', fraction: '' }]

  if (cfg.grainRecipe && cfg.grainRecipe.length > 0) {
    mode = 'blend'
    blendRows = cfg.grainRecipe.map(r => ({ id: nextRowId(), rawMaterialId: r.rawMaterialId, fraction: r.fraction }))
  } else if (cfg.rawMaterialId) {
    mode = 'single'
    singleId = cfg.rawMaterialId
  }

  return { productKey: cfg.productKey, mode, singleId, blendRows, saving: false, error: null }
}

function blendSum(rows: BlendRow[]): number {
  return rows.reduce((acc, r) => acc + (r.fraction === '' ? 0 : Number(r.fraction)), 0)
}

function recipeSum(rows: BlendRecipeEditorRow[]): number {
  return rows.reduce((acc, r) => acc + (r.fraction === '' ? 0 : Number(r.fraction)), 0)
}

function initRecipeEditor(cfg: Cfg): BlendRecipeEditor {
  if (cfg.blendRecipe && cfg.blendRecipe.length > 0) {
    return {
      rows: cfg.blendRecipe.map(r => ({ id: nextRecipeRowId(), kind: r.kind, ref: r.ref, fraction: r.fraction })),
      saving: false,
      error: null,
    }
  }
  return {
    rows: [{ id: nextRecipeRowId(), kind: 'intermediate', ref: '', fraction: '' }],
    saving: false,
    error: null,
  }
}

export default function ProductConfigPage() {
  const [configs, setConfigs] = useState<Cfg[]>([])
  const [unmatchedVarieties, setUnmatchedVarieties] = useState<string[]>([])
  const [rawMaterials, setRawMaterials] = useState<RawMaterial[]>([])
  const [productKey, setProductKey] = useState('')
  const [kg, setKg] = useState<number | ''>('')
  const [min, setMin] = useState<number | ''>('')
  const [yieldP, setYieldP] = useState<number | ''>('')
  const [pending, setPending] = useState<{ key: string; kgPerDrum: number; minStockKg: number; yieldPct: number } | null>(null)
  const [audit, setAudit] = useState<Audit[]>([])
  const [expandedMapping, setExpandedMapping] = useState<string | null>(null)
  const [editors, setEditors] = useState<Record<string, MappingEditor>>({})
  const [expandedRecipe, setExpandedRecipe] = useState<string | null>(null)
  const [recipeEditors, setRecipeEditors] = useState<Record<string, BlendRecipeEditor>>({})
  const [deactivatedRefs, setDeactivatedRefs] = useState<Record<string, { jobs: number; adjustments: number; blendUses: number }>>({})
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [reactivateError, setReactivateError] = useState<string | null>(null)

  const load = async () => {
    const [cfgs, unmatched, rms] = await Promise.all([
      apiGet<Cfg[]>('/product-config?includeInactive=1'),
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
    await apiPost(`/product-config/${pending.key}`, { kgPerDrum: pending.kgPerDrum, minStockKg: pending.minStockKg, yieldPct: pending.yieldPct })
    setPending(null); setProductKey(''); setKg(''); setMin(''); setYieldP(''); load()
  }
  const showAudit = async (key: string) => setAudit(await apiGet<Audit[]>(`/product-config/${key}/audit`))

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
        if (Math.abs(sum - 1) > 0.01) {
          updateEditor(ed.productKey, { saving: false, error: `Fractions must sum to 1 (currently ${sum.toFixed(3)}).` })
          return
        }
        const hasEmpty = ed.blendRows.some(r => !r.rawMaterialId || r.fraction === '' || Number(r.fraction) <= 0)
        if (hasEmpty) { updateEditor(ed.productKey, { saving: false, error: 'All blend rows need a material and fraction > 0.' }); return }
        body = { grainRecipe: ed.blendRows.map(r => ({ rawMaterialId: r.rawMaterialId, fraction: Number(r.fraction) })) }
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
    if (Math.abs(sum - 1) > 0.01) {
      updateRecipeEditor(pk, { saving: false, error: `Fractions must sum to 1 (currently ${sum.toFixed(3)}).` })
      return
    }
    const hasEmpty = ed.rows.some(r => !r.ref || r.fraction === '' || Number(r.fraction) <= 0)
    if (hasEmpty) {
      updateRecipeEditor(pk, { saving: false, error: 'All rows need a ref and fraction > 0.' })
      return
    }
    try {
      await apiPost(`/product-config/${pk}/blend-recipe`, {
        blendRecipe: ed.rows.map(r => ({ kind: r.kind, ref: r.ref, fraction: Number(r.fraction) })),
      })
      setExpandedRecipe(null)
      await load()
    } catch {
      updateRecipeEditor(pk, { saving: false, error: 'Save failed. Check console.' })
    }
  }

  // Delete / deactivate / reactivate
  const deleteConfig = async (pk: string) => {
    if (!window.confirm(`Delete "${pk}" product config? This may deactivate it instead if it has existing references.`)) return
    setDeleteError(null)
    try {
      const result = await apiDelete<{ deleted?: boolean; deactivated?: boolean; refs?: { jobs: number; adjustments: number; blendUses: number } }>(`/product-config/${pk}`)
      if (result.deactivated && result.refs) {
        setDeactivatedRefs(prev => ({ ...prev, [pk]: result.refs! }))
      }
      if (result.deleted || result.deactivated) {
        await load()
      }
    } catch {
      setDeleteError(`Failed to delete "${pk}". Check your permissions or try again.`)
    }
  }

  const reactivateConfig = async (pk: string) => {
    setReactivateError(null)
    try {
      await apiPost(`/product-config/${pk}/reactivate`, {})
      await load()
    } catch {
      setReactivateError(`Failed to reactivate "${pk}". Check your permissions or try again.`)
    }
  }

  // Active configs for use in blend recipe intermediate picker (excludes inactive)
  const activeConfigs = configs.filter(c => c.active !== false)

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Intermediate Goods Config — Kg per drum</h1>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>

      {deleteError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700">{deleteError}</div>
      )}
      {reactivateError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700">{reactivateError}</div>
      )}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <input value={productKey} onChange={e => setProductKey(e.target.value)} placeholder="Intermediate goods (e.g. ragi)"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <input type="number" value={kg} onChange={e => setKg(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="kg per full drum" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <input type="number" min={0} value={min} onChange={e => setMin(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="min stock (kg) — safety floor for shortfall alerts" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <input type="number" min={1} max={100} value={yieldP} onChange={e => setYieldP(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="extraction yield % (default 92) — grain load = flour ÷ yield" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <button onClick={() => productKey && kg !== '' && setPending({ key: productKey, kgPerDrum: Number(kg), minStockKg: min === '' ? 0 : Number(min), yieldPct: yieldP === '' ? 0.92 : Number(yieldP) / 100 })}
          className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium">Save change</button>
        {pending && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm">
            <p className="text-amber-800">Set {pending.key} → {pending.kgPerDrum} kg/drum, min {pending.minStockKg} kg, yield {Math.round(pending.yieldPct * 100)}%? Affects future drum→kg calcs, stock alerts, and grain load targets.</p>
            <div className="grid grid-cols-2 gap-2 mt-2">
              <button onClick={save} className="bg-amber-600 text-white rounded-lg py-2 text-sm">Yes, change it</button>
              <button onClick={() => setPending(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
            </div>
          </div>
        )}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="text-xs font-medium text-gray-500 mb-2">Configured products</p>
        {configs.map(c => {
          const isInactive = c.active === false
          const isUnmatched = !isInactive && unmatchedVarieties.includes(c.productKey)
          const isBlend = c.productType === 'blend'
          const isExpanded = expandedMapping === c.productKey
          const isRecipeExpanded = expandedRecipe === c.productKey
          const ed = editors[c.productKey]
          const recipeEd = recipeEditors[c.productKey]

          return (
            <div key={c._id} className={`py-2 text-sm border-t first:border-t-0 ${isInactive ? 'opacity-60' : ''}`}>
              <div className="flex justify-between items-start gap-2">
                <span className={isInactive ? 'text-gray-400' : ''}>
                  {c.productKey} · <b>{c.kgPerDrum} kg/drum</b> · min {c.minStockKg ?? 0} kg · yield {Math.round((c.yieldPct ?? 0.92) * 100)}%
                  {c.needsReview && (
                    <span className="ml-2 inline-block rounded bg-amber-100 text-amber-800 text-[10px] font-medium px-1.5 py-0.5 align-middle">
                      Needs review
                    </span>
                  )}
                </span>
                <div className="flex gap-2 shrink-0">
                  <button onClick={() => showAudit(c.productKey)} className="text-xs text-blue-600">history</button>
                  <button
                    onClick={() => deleteConfig(c.productKey)}
                    className="text-xs text-red-500"
                  >delete</button>
                </div>
              </div>

              {/* Deactivated banner */}
              {isInactive && (
                <div className="mt-1 flex items-center gap-2 flex-wrap">
                  {deactivatedRefs[c.productKey] ? (
                    <span className="inline-block rounded bg-gray-100 text-gray-600 text-[10px] font-medium px-1.5 py-0.5">
                      Deactivated — {deactivatedRefs[c.productKey].jobs} jobs / {deactivatedRefs[c.productKey].adjustments} adjustments / {deactivatedRefs[c.productKey].blendUses} blend uses reference it
                    </span>
                  ) : (
                    <span className="inline-block rounded bg-gray-100 text-gray-600 text-[10px] font-medium px-1.5 py-0.5">
                      Deactivated — referenced by existing data
                    </span>
                  )}
                  <button
                    onClick={() => reactivateConfig(c.productKey)}
                    className="text-xs text-blue-600 font-medium"
                  >Reactivate</button>
                </div>
              )}

              {!isInactive && (
                <>
                  {/* Product-type toggle: Milled vs Blend */}
                  <div className="mt-1.5 flex gap-1 items-center">
                    <span className="text-xs text-gray-500 mr-1">Type:</span>
                    <button
                      disabled={isBlend}
                      title={isBlend ? 'To change type, deactivate/delete and re-create' : undefined}
                      className={`px-2 py-0.5 rounded text-xs font-medium ${!isBlend ? 'bg-blue-600 text-white' : 'bg-white border border-gray-200 text-gray-400 cursor-not-allowed opacity-50'}`}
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
                      className={`px-2 py-0.5 rounded text-xs font-medium ${isBlend ? 'bg-blue-600 text-white' : 'bg-white border border-gray-200 text-gray-600'}`}
                    >
                      Blend
                    </button>
                  </div>

                  {/* WS-6 21b: machine-filled toggle — drives the fill task's method (routes machine vs manual fillers) */}
                  <label className="mt-1 flex items-center gap-1.5 text-xs text-gray-600 w-fit cursor-pointer">
                    <input type="checkbox" checked={!!c.machineFilled}
                      onChange={async e => { await apiPost(`/product-config/${c.productKey}/machine-filled`, { machineFilled: e.target.checked }); await load() }} />
                    Machine-filled (else manual)
                  </label>

                  {/* Blend product: blend-recipe editor */}
                  {isBlend && (
                    <div className="mt-1 flex items-center gap-2 flex-wrap">
                      {c.blendRecipe && c.blendRecipe.length > 0 && (
                        <span className="text-xs text-gray-500">
                          Recipe: {c.blendRecipe.map(r => `${r.ref} (${(r.fraction * 100).toFixed(0)}%)`).join(', ')}
                        </span>
                      )}
                      <button
                        onClick={() => isRecipeExpanded ? setExpandedRecipe(null) : openRecipeEditor(c)}
                        className="text-xs text-blue-600 ml-auto"
                      >
                        {isRecipeExpanded ? 'close' : 'set recipe'}
                      </button>
                    </div>
                  )}

                  {/* Blend-recipe inline editor */}
                  {isBlend && isRecipeExpanded && recipeEd && (
                    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-2">
                      <p className="text-xs font-medium text-gray-600">Blend recipe components</p>
                      <div className="space-y-1">
                        {recipeEd.rows.map(row => (
                          <div key={row.id} className="flex gap-1 items-center">
                            {/* Kind select */}
                            <select
                              value={row.kind}
                              onChange={e => updateRecipeRow(c.productKey, row.id, { kind: e.target.value as 'intermediate' | 'additive', ref: '' })}
                              className="w-28 border border-gray-200 rounded-lg px-2 py-1.5 text-xs bg-white shrink-0"
                            >
                              <option value="intermediate">Intermediate flour</option>
                              <option value="additive">Additive</option>
                            </select>
                            {/* Ref select */}
                            <select
                              value={row.ref}
                              onChange={e => updateRecipeRow(c.productKey, row.id, { ref: e.target.value })}
                              className="flex-1 border border-gray-200 rounded-lg px-2 py-1.5 text-xs bg-white"
                            >
                              <option value="">Select…</option>
                              {row.kind === 'intermediate'
                                ? activeConfigs
                                    .filter(ac => ac.productKey !== c.productKey && ac.productType !== 'blend')
                                    .map(ac => (
                                      <option key={ac.productKey} value={ac.productKey}>{ac.productKey}</option>
                                    ))
                                : rawMaterials.map(m => (
                                    <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>
                                  ))
                              }
                            </select>
                            {/* Fraction */}
                            <input
                              type="number"
                              min={0}
                              max={1}
                              step={0.01}
                              value={row.fraction}
                              onChange={e => updateRecipeRow(c.productKey, row.id, { fraction: e.target.value === '' ? '' : Number(e.target.value) })}
                              placeholder="fraction"
                              className="w-20 border border-gray-200 rounded-lg px-2 py-1.5 text-xs"
                            />
                            <button
                              onClick={() => {
                                const rows = recipeEd.rows.filter(r => r.id !== row.id)
                                updateRecipeEditor(c.productKey, { rows: rows.length ? rows : [{ id: nextRecipeRowId(), kind: 'intermediate', ref: '', fraction: '' }] })
                              }}
                              className="text-red-500 text-xs px-1"
                              aria-label="Remove row"
                            >✕</button>
                          </div>
                        ))}
                      </div>
                      <div className="flex items-center justify-between">
                        <button
                          onClick={() => updateRecipeEditor(c.productKey, { rows: [...recipeEd.rows, { id: nextRecipeRowId(), kind: 'intermediate', ref: '', fraction: '' }] })}
                          className="text-xs text-blue-600"
                        >+ add row</button>
                        <span className={`text-xs font-medium ${Math.abs(recipeSum(recipeEd.rows) - 1) <= 0.01 ? 'text-green-700' : 'text-amber-700'}`}>
                          Sum: {recipeSum(recipeEd.rows).toFixed(3)}
                        </span>
                      </div>
                      {recipeEd.error && <p className="text-xs text-red-600">{recipeEd.error}</p>}
                      <div className="flex gap-2">
                        <button
                          onClick={() => saveRecipe(c.productKey)}
                          disabled={recipeEd.saving}
                          className="flex-1 bg-blue-600 text-white rounded-lg py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          {recipeEd.saving ? 'Saving…' : 'Save recipe'}
                        </button>
                        <button
                          onClick={() => setExpandedRecipe(null)}
                          className="px-3 border border-gray-200 rounded-lg py-1.5 text-xs"
                        >Cancel</button>
                      </div>
                    </div>
                  )}

                  {/* Milled product: raw material mapping */}
                  {!isBlend && (
                    <div className="mt-1 flex items-center gap-2 flex-wrap">
                      {c.rawMaterialId && !c.grainRecipe?.length && (
                        <span className="text-xs text-gray-500">
                          Raw: {rawMaterials.find(m => m._id === c.rawMaterialId)?.name ?? c.rawMaterialId}
                        </span>
                      )}
                      {c.grainRecipe && c.grainRecipe.length > 0 && (
                        <span className="text-xs text-gray-500">
                          Blend: {c.grainRecipe.map(r => {
                            const mat = rawMaterials.find(m => m._id === r.rawMaterialId)
                            return `${mat?.name ?? r.rawMaterialId} (${(r.fraction * 100).toFixed(0)}%)`
                          }).join(', ')}
                        </span>
                      )}
                      {isUnmatched && (
                        <span className="inline-block rounded bg-amber-100 text-amber-800 text-[10px] font-medium px-1.5 py-0.5">
                          No raw material mapped — milling won't deduct stock
                        </span>
                      )}
                      <button
                        onClick={() => isExpanded ? setExpandedMapping(null) : openMappingEditor(c)}
                        className="text-xs text-blue-600 ml-auto"
                      >
                        {isExpanded ? 'close' : 'set mapping'}
                      </button>
                    </div>
                  )}

                  {/* Inline mapping editor (milled only) */}
                  {!isBlend && isExpanded && ed && (
                    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-2">
                      {/* Mode toggle */}
                      <div className="flex gap-1">
                        {(['none', 'single', 'blend'] as MappingMode[]).map(m => (
                          <button
                            key={m}
                            onClick={() => updateEditor(c.productKey, { mode: m, error: null })}
                            className={`px-2 py-1 rounded text-xs font-medium capitalize ${ed.mode === m ? 'bg-blue-600 text-white' : 'bg-white border border-gray-200 text-gray-600'}`}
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
                          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white"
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
                                className="flex-1 border border-gray-200 rounded-lg px-2 py-1.5 text-xs bg-white"
                              >
                                <option value="">Select…</option>
                                {rawMaterials.map(m => (
                                  <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>
                                ))}
                              </select>
                              <input
                                type="number"
                                min={0}
                                max={1}
                                step={0.01}
                                value={row.fraction}
                                onChange={e => {
                                  const rows = ed.blendRows.map(r => r.id === row.id ? { ...r, fraction: (e.target.value === '' ? '' : Number(e.target.value)) as number | '' } : r)
                                  updateEditor(c.productKey, { blendRows: rows })
                                }}
                                placeholder="fraction"
                                className="w-20 border border-gray-200 rounded-lg px-2 py-1.5 text-xs"
                              />
                              <button
                                onClick={() => {
                                  const rows = ed.blendRows.filter(r => r.id !== row.id)
                                  updateEditor(c.productKey, { blendRows: rows.length ? rows : [{ id: nextRowId(), rawMaterialId: '', fraction: '' }] })
                                }}
                                className="text-red-500 text-xs px-1"
                                aria-label="Remove row"
                              >✕</button>
                            </div>
                          ))}
                          <div className="flex items-center justify-between">
                            <button
                              onClick={() => updateEditor(c.productKey, { blendRows: [...ed.blendRows, { id: nextRowId(), rawMaterialId: '', fraction: '' }] })}
                              className="text-xs text-blue-600"
                            >+ add row</button>
                            <span className={`text-xs font-medium ${Math.abs(blendSum(ed.blendRows) - 1) <= 0.01 ? 'text-green-700' : 'text-amber-700'}`}>
                              Sum: {blendSum(ed.blendRows).toFixed(3)}
                            </span>
                          </div>
                        </div>
                      )}

                      {ed.error && <p className="text-xs text-red-600">{ed.error}</p>}

                      <div className="flex gap-2">
                        <button
                          onClick={() => saveMapping(ed)}
                          disabled={ed.saving}
                          className="flex-1 bg-blue-600 text-white rounded-lg py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          {ed.saving ? 'Saving…' : 'Save mapping'}
                        </button>
                        <button
                          onClick={() => setExpandedMapping(null)}
                          className="px-3 border border-gray-200 rounded-lg py-1.5 text-xs"
                        >Cancel</button>
                      </div>
                    </div>
                  )}
                </>
              )}

              {!isInactive && c.psdSpec && <div><PsdSpecEditor productKey={c.productKey} spec={c.psdSpec} onSaved={load} /></div>}
              {!isInactive && typeof c.lotSizeDrums === 'number' && <div className="mt-1"><LotSizeEditor productKey={c.productKey} value={c.lotSizeDrums} onSaved={load} /></div>}
            </div>
          )
        })}
        {configs.length === 0 && <p className="text-sm text-gray-400">None yet.</p>}
      </div>

      {audit.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-500 mb-2">Change history</p>
          <ul className="text-xs text-gray-500 space-y-1">
            {audit.map(a => (
              <li key={a._id}>
                {a.param === 'psdSpec' ? 'PSD ranges updated' : a.param === 'lotSizeDrums' ? `Lot size → ${String(a.newValue)} drums` : a.param === 'raw_mapping' ? `Raw mapping → ${String(a.newValue)}` : `${String(a.newValue)} kg/drum`} · by {a.changedBy} · {new Date(a.createdAt).toLocaleString()}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
