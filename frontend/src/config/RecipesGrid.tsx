import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Upload } from 'lucide-react'
import { apiPost } from '../api/client'
import { parseCsv, csvCell, unFormula } from '../inventory/RecordGrid'
import { useGridClipboard, type PasteCell, type CellPos } from '../inventory/useGridClipboard'
import { toParts, toFraction, isFull, fmtParts, totalText } from './recipeParts'

// Recipes as a spreadsheet (Tahsin 2026-11-04): one row per ingredient, grouped by product, in parts of 100. Edits are a
// draft per product until Save — a half-edited recipe is not 100 and the server would refuse it — and a product saves
// only at exactly 100. Search finds products by name or by any ingredient ("cocoa" lists every product that uses it).
// Copy / cut / paste work as in the other grids; a block pasted into a product adds lines when it is longer than the
// recipe, and never spills into the next product. CSV: one line per ingredient; uploading replaces the recipe of each
// product in the file (others untouched), after a preview of every change.
// "Frying / process" lines (Tahsin 2026-11-10) are materials used up in making — frying oil, frying ghee — and sit on
// top of the 100: the recipe proper still adds up to exactly 100, the process lines are extra (costed and drawn as-is).

type Kind = 'raw_grain' | 'grain' | 'repack' | 'additive' | 'intermediate' | 'process'
export interface RecipeCfg {
  productKey: string; productType?: 'milled' | 'blend'
  blendRecipe?: { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number; process?: boolean }[]
  milledRecipe?: { rawMaterialId: string; fraction: number }[]
}
interface Material { _id: string; name: string; category?: string }
interface Line { id: string; kind: Kind; ref: string; parts: number | '' }
type Opt = { v: string; label: string }

const KIND_LABEL: Record<Kind, string> = { raw_grain: 'Raw grain', grain: 'Milled flour', repack: 'Repack item', additive: 'Additive', intermediate: 'Intermediate (old)', process: 'Frying / process' }
const BLEND_KINDS: Kind[] = ['grain', 'additive', 'repack', 'process']
const TYPE_LABEL = { milled: 'Multigrain (milled)', blend: 'Assembled' } as const
let seq = 0
const newId = () => `n${++seq}`

const linesOf = (c: RecipeCfg): Line[] => (c.productType === 'blend'
  ? (c.blendRecipe ?? []).map((r, i) => ({ id: `s${i}`, kind: (r.process ? 'process' : r.kind) as Kind, ref: r.ref, parts: toParts(r.fraction) }))
  : (c.milledRecipe ?? []).map((r, i) => ({ id: `s${i}`, kind: 'raw_grain' as Kind, ref: r.rawMaterialId, parts: toParts(r.fraction) })))
/** The recipe proper — what must make 100. Frying / process lines are on top and never count here. */
const totalOf = (ls: Line[]) => ls.reduce((a, l) => a + (l.kind === 'process' || l.parts === '' ? 0 : Number(l.parts)), 0)
const processOf = (ls: Line[]) => ls.reduce((a, l) => a + (l.kind !== 'process' || l.parts === '' ? 0 : Number(l.parts)), 0)
const sameLines = (a: Line[], b: Line[]) => a.length === b.length && a.every((l, i) => l.kind === b[i].kind && l.ref === b[i].ref && Number(l.parts) === Number(b[i].parts))
const parsePartsText = (raw: string): number | '' | null => {
  const t = raw.trim().replace(/%$/, '').replace(/,/g, '')
  if (t === '') return ''
  const n = Number(t)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export default function RecipesGrid({ configs, materials, flourOptions, onSaved }: {
  configs: RecipeCfg[]
  materials: Material[]
  flourOptions: Opt[]                 // milled flours a blend's "Milled flour" line can use (productKey + label)
  onSaved: () => Promise<void>
}) {
  const products = useMemo(() => configs.filter(c => c.productType === 'blend' || (c.milledRecipe?.length ?? 0) > 0), [configs])
  const saved = useMemo(() => new Map(products.map(c => [c.productKey, linesOf(c)])), [products])
  const typeOf = (pk: string): 'milled' | 'blend' => (products.find(c => c.productKey === pk)?.productType === 'blend' ? 'blend' : 'milled')
  const [drafts, setDrafts] = useState<Record<string, Line[]>>({})
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<{ key: 'product' | 'type' | 'total'; dir: 1 | -1 }>({ key: 'product', dir: 1 })
  const [only, setOnly] = useState<'all' | 'off' | 'unsaved'>('all')
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null)
  const [errs, setErrs] = useState<Record<string, string>>({})      // `${pk}|${productError}` or per cell `${pk}|${lineId}|${col}`
  const [plan, setPlan] = useState<{ items: { pk: string; before: Line[]; after: Line[] }[]; errors: string[] } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const linesFor = (pk: string) => drafts[pk] ?? saved.get(pk) ?? []
  const dirty = (pk: string) => !!drafts[pk] && !sameLines(drafts[pk], saved.get(pk) ?? [])
  const dirtyKeys = products.map(c => c.productKey).filter(dirty)

  // Leaving with unsaved recipes asks first.
  useEffect(() => {
    if (!dirtyKeys.length) return
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [dirtyKeys.length])

  // ── what each kind of line can use ──
  const matOpts = (cat: string): Opt[] => materials.filter(m => m.category === cat).map(m => ({ v: m._id, label: m.name })).sort((a, b) => a.label.localeCompare(b.label))
  const optsFor = (pk: string, kind: Kind): Opt[] =>
    kind === 'raw_grain' ? matOpts('grain')
      : kind === 'grain' ? flourOptions.filter(o => o.v !== pk)
        : kind === 'repack' ? matOpts('other')
          : kind === 'additive' ? matOpts('additive')
            : kind === 'process' ? [...matOpts('other'), ...matOpts('additive')].sort((a, b) => a.label.localeCompare(b.label))
            : configs.filter(c => c.productKey !== pk).map(c => ({ v: c.productKey, label: c.productKey }))
  const kindsFor = (pk: string): Kind[] => (typeOf(pk) === 'blend' ? BLEND_KINDS : ['raw_grain'])
  const refLabel = (pk: string, l: Line) => optsFor(pk, l.kind).find(o => o.v === l.ref)?.label ?? (l.ref ? `${l.ref} (not found)` : '')
  const matchOpt = (opts: Opt[], raw: string) => {
    const t = raw.trim().toLowerCase()
    return opts.find(o => o.v.toLowerCase() === t || o.label.toLowerCase() === t) ?? opts.find(o => o.label.toLowerCase().startsWith(`${t} (`)) ?? null
  }
  const matchKind = (pk: string, raw: string): Kind | null => {
    const t = raw.trim().toLowerCase()
    return kindsFor(pk).find(k => k === t || KIND_LABEL[k].toLowerCase() === t) ?? null
  }

  // ── view: products filtered + sorted, then their lines flattened (clipboard rows) ──
  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const hay = (pk: string) => [pk, TYPE_LABEL[typeOf(pk)], ...linesFor(pk).map(l => refLabel(pk, l))].join(' ').toLowerCase()
    const off = (pk: string) => !isFull(totalOf(linesFor(pk)))
    return products.map(c => c.productKey)
      .filter(pk => words.every(w => hay(pk).includes(w)))
      .filter(pk => only === 'all' || (only === 'off' ? off(pk) : dirty(pk)))
      .sort((a, b) => (sort.key === 'type' ? typeOf(a).localeCompare(typeOf(b)) || a.localeCompare(b)
        : sort.key === 'total' ? Math.abs(totalOf(linesFor(b)) - 100) - Math.abs(totalOf(linesFor(a)) - 100) || a.localeCompare(b)
          : a.localeCompare(b, undefined, { sensitivity: 'base' })) * sort.dir)
  }, [products, q, sort, only, drafts, materials, flourOptions])   // eslint-disable-line react-hooks/exhaustive-deps
  const flat = useMemo(() => shown.flatMap(pk => linesFor(pk).map((l, idx) => ({ pk, idx, line: l }))), [shown, drafts, saved])   // eslint-disable-line react-hooks/exhaustive-deps

  // ── editing (drafts) ──
  const setLines = (pk: string, f: (ls: Line[]) => Line[]) => setDrafts(d => ({ ...d, [pk]: f(d[pk] ?? saved.get(pk) ?? []) }))
  const clearErrs = (prefix: string) => setErrs(e => Object.fromEntries(Object.entries(e).filter(([k]) => !k.startsWith(prefix))))
  /** One typed / pasted value into a line's column (2 kind, 3 ingredient, 4 parts). Returns an error, or null. */
  const applyCell = (ls: Line[], pk: string, idx: number, col: number, raw: string): string | null => {
    while (ls.length <= idx) ls.push({ id: newId(), kind: kindsFor(pk)[0], ref: '', parts: '' })
    const l = { ...ls[idx] }
    if (col === 2) {
      if (raw.trim() === '') return null
      const k = matchKind(pk, raw)
      if (!k) return `“${raw}” is not a kind this product takes (${kindsFor(pk).map(x => KIND_LABEL[x]).join(', ')}).`
      if (k !== l.kind) { l.kind = k; if (!optsFor(pk, k).some(o => o.v === l.ref)) l.ref = '' }
    } else if (col === 3) {
      if (raw.trim() === '') l.ref = ''
      else {
        const o = matchOpt(optsFor(pk, l.kind), raw)
        if (!o) return `“${raw}” is not a ${KIND_LABEL[l.kind].toLowerCase()} on file.`
        l.ref = o.v
      }
    } else if (col === 4) {
      const p = parsePartsText(raw)
      if (p === null) return `“${raw}” is not a number of parts.`
      l.parts = p
    }
    ls[idx] = l
    return null
  }
  const editCell = (pk: string, idx: number, col: number, raw: string) => {
    const key = `${pk}|${linesFor(pk)[idx]?.id}|${col}`
    const ls = [...linesFor(pk)]
    const e = applyCell(ls, pk, idx, col, raw)
    if (e) { setErrs(x => ({ ...x, [key]: e })); return false }
    clearErrs(key); setLines(pk, () => ls)
    return true
  }

  const clip = useGridClipboard({
    rows: flat.length, cols: 5, grow: true,
    read: (r, c) => {
      const f = flat[r]; if (!f) return ''
      return c === 0 ? f.pk : c === 1 ? TYPE_LABEL[typeOf(f.pk)] : c === 2 ? KIND_LABEL[f.line.kind] : c === 3 ? refLabel(f.pk, f.line) : f.line.parts === '' ? '' : String(f.line.parts)
    },
    editable: (r, c) => c >= 3 || (c === 2 && !!flat[r] && typeOf(flat[r].pk) === 'blend'),
    write: (cells: PasteCell[], how: 'paste' | 'cut', origin: CellPos) => {
      const start = flat[origin.r]; if (!start) return
      // Everything lands in the product the selection starts in — a longer block adds lines to it.
      const pk = start.pk
      const ls = [...linesFor(pk)]
      const problems: string[] = []
      for (const x of cells.sort((a, b) => a.r - b.r || a.c - b.c)) {
        const idx = start.idx + (x.r - origin.r)
        const e = applyCell(ls, pk, idx, x.c, x.raw)
        if (e) problems.push(`Line ${idx + 1}: ${e}`)
      }
      setLines(pk, () => ls)
      setMsg({ text: `${how === 'cut' ? 'Cut' : 'Pasted'} into ${pk} — not saved yet.${problems.length ? ` ${problems.length} value(s) skipped: ${problems.slice(0, 3).join(' ')}${problems.length > 3 ? ' …' : ''}` : ''}`, bad: problems.length > 0 })
    },
  })

  // ── saving ──
  const problemOf = (pk: string, ls: Line[]): string | null => {
    if (!ls.length) return 'A recipe needs at least one ingredient.'
    if (ls.some(l => !l.ref)) return 'Every line needs an ingredient.'
    if (ls.some(l => l.parts === '' || Number(l.parts) <= 0)) return 'Every line needs parts above 0.'
    if (ls.some(l => !optsFor(pk, l.kind).some(o => o.v === l.ref))) return 'An ingredient is not on file any more — pick it again.'
    const refs = ls.map(l => `${l.kind}|${l.ref}`)
    if (new Set(refs).size !== refs.length) return 'An ingredient is listed twice — add its parts into one line.'
    const t = totalOf(ls)
    if (!isFull(t)) return `The parts must add up to 100 (now ${totalText(t)})${processOf(ls) > 0 ? ' — frying / process lines are on top and not counted' : ''}.`
    return null
  }
  const saveOne = async (pk: string, ls: Line[]) => {
    const p = problemOf(pk, ls)
    if (p) throw new Error(p)
    if (typeOf(pk) === 'blend') {
      // A process line goes to the server as the material's own kind (additive or repack) flagged process.
      const kindOfMaterial = (ref: string) => (materials.find(m => m._id === ref)?.category === 'additive' ? 'additive' : 'repack')
      await apiPost(`/product-config/${encodeURIComponent(pk)}/blend-recipe`, {
        blendRecipe: ls.map(l => l.kind === 'process'
          ? { kind: kindOfMaterial(l.ref), ref: l.ref, fraction: toFraction(Number(l.parts)), process: true }
          : { kind: l.kind, ref: l.ref, fraction: toFraction(Number(l.parts)) }),
      })
    } else {
      await apiPost(`/product-config/${encodeURIComponent(pk)}/raw-mapping`, { milledRecipe: ls.map(l => ({ rawMaterialId: l.ref, fraction: toFraction(Number(l.parts)) })) })
    }
  }
  const saveMany = async (items: { pk: string; lines: Line[] }[]) => {
    setBusy('save'); setMsg(null)
    const failed: string[] = []
    for (const it of items) {
      try { await saveOne(it.pk, it.lines); clearErrs(`${it.pk}|`); setDrafts(d => { const { [it.pk]: _, ...rest } = d; return rest }) }
      catch (e) {
        const m = e instanceof Error ? e.message : ''
        const text = m.startsWith('{') ? 'The server refused it — an ingredient may no longer be valid.' : m || 'Could not save.'
        failed.push(`${it.pk}: ${text}`); setErrs(x => ({ ...x, [`${it.pk}|product`]: text }))
      }
    }
    await onSaved()
    setBusy(null)
    const ok = items.length - failed.length
    setMsg({ text: `${ok} recipe${ok === 1 ? '' : 's'} saved${failed.length ? ` · ${failed.length} not saved: ${failed.join(' · ')}` : '.'}`, bad: failed.length > 0 })
  }
  const discard = (pk: string) => { setDrafts(d => { const { [pk]: _, ...rest } = d; return rest }); clearErrs(`${pk}|`) }

  // ── CSV ──
  const HEAD = ['Product', 'Type', 'Kind', 'Ingredient', 'Parts']
  const download = () => {
    const out = [HEAD, ...shown.flatMap(pk => linesFor(pk).map(l => [pk, TYPE_LABEL[typeOf(pk)], KIND_LABEL[l.kind], refLabel(pk, l), l.parts === '' ? '' : String(l.parts)]))]
    const blob = new Blob(['﻿' + out.map(r => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `recipes-${new Date().toISOString().slice(0, 10)}.csv`; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  const readCsv = async (file: File) => {
    setMsg(null)
    const grid = parseCsv(await file.text()).map(r => r.map(unFormula))
    const head = (grid[0] ?? []).map(h => h.trim().toLowerCase())
    const at = (name: string) => head.indexOf(name)
    const [iP, iK, iI, iParts] = [at('product'), at('kind'), at('ingredient'), at('parts')]
    if (iP < 0 || iI < 0 || iParts < 0) { setPlan({ items: [], errors: ['The file needs Product, Ingredient and Parts columns — start from Download CSV.'] }); return }
    const errors: string[] = []
    const byPk = new Map<string, Line[]>()
    grid.slice(1).forEach((line, n) => {
      const where = `Line ${n + 2}`
      const name = (line[iP] ?? '').trim()
      const pk = products.find(c => c.productKey.toLowerCase() === name.toLowerCase())?.productKey
      if (!pk) { errors.push(`${where}: “${name}” is not a product with a recipe.`); return }
      const ls = byPk.get(pk) ?? []
      const kind = iK >= 0 && (line[iK] ?? '').trim() ? matchKind(pk, line[iK]) : kindsFor(pk)[0]
      if (!kind) { errors.push(`${where} (${pk}): kind “${line[iK]}” — this product takes ${kindsFor(pk).map(k => KIND_LABEL[k]).join(', ')}.`); return }
      const o = matchOpt(optsFor(pk, kind), line[iI] ?? '')
      if (!o) { errors.push(`${where} (${pk}): “${line[iI]}” is not a ${KIND_LABEL[kind].toLowerCase()} on file.`); return }
      const parts = parsePartsText(line[iParts] ?? '')
      if (parts === null || parts === '' || parts <= 0) { errors.push(`${where} (${pk}): parts “${line[iParts]}” must be a number above 0.`); return }
      ls.push({ id: newId(), kind, ref: o.v, parts })
      byPk.set(pk, ls)
    })
    const items: { pk: string; before: Line[]; after: Line[] }[] = []
    for (const [pk, after] of byPk) {
      const p = problemOf(pk, after)
      if (p) { errors.push(`${pk}: ${p} — not changed.`); continue }
      const before = saved.get(pk) ?? []
      if (!sameLines(before, after)) items.push({ pk, before, after })
    }
    setPlan({ items, errors })
  }

  const th = 'sticky top-0 z-20 bg-surface-solid border-b border-line px-2 py-2 text-left text-[10.5px] font-bold uppercase tracking-wide text-ink-faint whitespace-nowrap select-none'
  const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs font-semibold text-ink hover:bg-surface-alt disabled:opacity-50'
  const sortBtn = (key: 'product' | 'type' | 'total', label: string) => (
    <button type="button" className="inline-flex items-center gap-1 uppercase hover:text-ink" onClick={() => setSort(s => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : 1 }))}>
      {label}<span aria-hidden className={sort.key === key ? 'text-ink' : 'opacity-0'}>{sort.dir === 1 ? '▲' : '▼'}</span>
    </button>
  )
  const inCls = 'w-full bg-transparent px-2 py-1.5 outline-none focus:bg-surface-solid focus:ring-2 focus:ring-inset focus:ring-accent'
  let flatIndex = -1

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search a product or an ingredient…" aria-label="Search recipes"
          className="w-72 max-w-full rounded-lg border border-line bg-surface px-3 py-1.5 text-sm" />
        <select value={only} onChange={e => setOnly(e.target.value as typeof only)} aria-label="Show" className="rounded-lg border border-line bg-surface px-2 py-1.5 text-xs">
          <option value="all">All recipes ({products.length})</option>
          <option value="off">Not 100 ({products.filter(c => !isFull(totalOf(linesFor(c.productKey)))).length})</option>
          <option value="unsaved">Unsaved ({dirtyKeys.length})</option>
        </select>
        <span className="flex-1" />
        {dirtyKeys.length > 0 && (
          <button type="button" disabled={!!busy} className="rounded-lg bg-ink px-3 py-1.5 text-xs font-semibold text-canvas disabled:opacity-50"
            onClick={() => void saveMany(dirtyKeys.map(pk => ({ pk, lines: linesFor(pk) })))}>{busy ? 'Saving…' : `Save all changed (${dirtyKeys.length})`}</button>
        )}
        <button type="button" className={btn} onClick={download} title="One line per ingredient, for the recipes shown"><Download size={13} /> Download CSV</button>
        <button type="button" className={btn} onClick={() => fileRef.current?.click()} title="Each product in the file gets the recipe in the file; you see every change first"><Upload size={13} /> Bulk edit (CSV)</button>
        <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void readCsv(f) }} />
      </div>
      <p className="text-xs text-ink-faint">Parts of 100 — e.g. 67, 18, 10, 5. Changes are kept as a draft until you save the product, and a recipe saves only when it adds up to exactly 100.
        Frying oil and other materials used up in making go in as <b>Frying / process</b> lines — per 100 of product, on top of the 100.
        Shift-click to select a block; Ctrl/⌘ C, X, V copy, cut and paste (to and from Excel too) — a longer block pasted into a product adds lines to it.</p>
      {msg && <p role="status" className={`text-xs ${msg.bad ? 'text-warn' : 'text-good'}`}>{msg.text}</p>}

      {plan && (
        <div className="space-y-2 rounded-xl border border-accent bg-surface p-3">
          <p className="text-sm font-semibold">{plan.items.length ? `${plan.items.length} recipe${plan.items.length === 1 ? '' : 's'} will change` : 'No recipe changes found in the file'}
            {plan.errors.length > 0 && <span className="text-bad"> · {plan.errors.length} problem{plan.errors.length === 1 ? '' : 's'}</span>}</p>
          {plan.errors.length > 0 && <ul className="max-h-40 list-disc overflow-auto pl-5 text-xs text-bad">{plan.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {plan.items.length > 0 && (
            <div className="max-h-80 space-y-2 overflow-auto">
              {plan.items.map(it => {
                const fmt = (ls: Line[]) => ls.map(l => `${refLabel(it.pk, l)} ${fmtParts(Number(l.parts))}`).join(' · ')
                return (
                  <div key={it.pk} className="rounded-lg border border-line px-2 py-1.5 text-xs">
                    <b>{it.pk}</b>
                    <p className="text-ink-faint line-through">{fmt(it.before) || '(no recipe)'}</p>
                    <p className="font-semibold">{fmt(it.after)}</p>
                  </div>
                )
              })}
            </div>
          )}
          <div className="flex gap-2">
            {plan.items.length > 0 && (
              <button type="button" disabled={!!busy} className="rounded-lg bg-ink px-3 py-1.5 text-sm font-semibold text-canvas disabled:opacity-50"
                onClick={() => { const items = plan.items.map(i => ({ pk: i.pk, lines: i.after })); setPlan(null); void saveMany(items) }}>
                {busy ? 'Saving…' : `Save ${plan.items.length} recipe${plan.items.length === 1 ? '' : 's'}`}</button>
            )}
            <button type="button" className="px-2 text-sm text-ink-soft underline" onClick={() => setPlan(null)}>Cancel</button>
          </div>
        </div>
      )}

      <div ref={clip.box} {...clip.handlers} className="max-h-[75vh] overflow-auto rounded-lg border border-line bg-surface">
        <table className="w-full border-separate border-spacing-0 text-sm tabular-nums">
          <thead>
            <tr>
              <th className={`${th} min-w-[14rem]`}>{sortBtn('product', 'Product')}</th>
              <th className={`${th} min-w-[9rem]`}>{sortBtn('type', 'Type')}</th>
              <th className={`${th} min-w-[8rem]`}>Kind</th>
              <th className={`${th} min-w-[16rem]`}>Ingredient</th>
              <th className={`${th} min-w-[6rem] text-right`}>{sortBtn('total', 'Parts')}</th>
              <th className={th} />
            </tr>
          </thead>
          {shown.map(pk => {
            const ls = linesFor(pk), total = totalOf(ls), extra = processOf(ls), isDirty = dirty(pk), type = typeOf(pk)
            const productErr = errs[`${pk}|product`]
            return (
              <tbody key={pk}>
                <tr>
                  <td colSpan={6} className={`border-t-2 border-line px-2 py-1.5 ${isDirty ? 'bg-warn-soft' : 'bg-surface-alt'}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <b>{pk}</b>
                      <span className="text-xs text-ink-faint">{TYPE_LABEL[type]}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${isFull(total) ? 'bg-good-soft text-good-ink' : 'bg-bad-soft text-bad'}`}>{totalText(total)}</span>
                      {extra > 0 && <span className="text-xs text-ink-soft">+ {fmtParts(extra)} frying / process</span>}
                      {isDirty && <span className="text-xs font-semibold text-warn">unsaved</span>}
                      {productErr && <span className="text-xs text-bad">{productErr}</span>}
                      <span className="flex-1" />
                      <button type="button" className="text-xs font-semibold text-accent-ink underline"
                        onClick={() => setLines(pk, l => [...l, { id: newId(), kind: kindsFor(pk)[0], ref: '', parts: '' }])}>+ ingredient</button>
                      {isDirty && <>
                        <button type="button" disabled={!!busy} onClick={() => void saveMany([{ pk, lines: ls }])}
                          className="rounded-lg bg-ink px-2.5 py-1 text-xs font-semibold text-canvas disabled:opacity-50">Save</button>
                        <button type="button" onClick={() => discard(pk)} className="text-xs text-ink-soft underline">Discard</button>
                      </>}
                    </div>
                  </td>
                </tr>
                {ls.map((l, idx) => {
                  flatIndex++
                  const r = flatIndex
                  const cellErr = (c: number) => errs[`${pk}|${l.id}|${c}`]
                  const tint = (c: number) => (cellErr(c) ? 'bg-bad-soft' : clip.multi && clip.inRange(r, c) ? 'bg-accent-soft' : '')
                  const opts = optsFor(pk, l.kind)
                  return (
                    <tr key={l.id} className="group">
                      <td {...clip.cellProps(r, 0)} className={`border-b border-line-soft px-2 py-1.5 text-xs text-ink-faint ${tint(0)}`}>{idx === 0 ? '' : pk}</td>
                      <td {...clip.cellProps(r, 1)} className={`border-b border-line-soft px-2 py-1.5 text-xs text-ink-faint ${tint(1)}`}>{idx === 0 ? '' : TYPE_LABEL[type]}</td>
                      <td {...clip.cellProps(r, 2)} className={`border-b border-line-soft p-0 ${tint(2)}`} title={cellErr(2)}>
                        {type === 'blend'
                          ? <select aria-label={`${pk} line ${idx + 1} kind`} value={l.kind} className={`${inCls} cursor-pointer`} onChange={e => editCell(pk, idx, 2, e.target.value)}>
                              {!BLEND_KINDS.includes(l.kind) && <option value={l.kind}>{KIND_LABEL[l.kind]}</option>}
                              {BLEND_KINDS.map(k => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                            </select>
                          : <span className="block px-2 py-1.5 text-ink-soft">{KIND_LABEL[l.kind]}</span>}
                      </td>
                      <td {...clip.cellProps(r, 3)} className={`border-b border-line-soft p-0 ${tint(3)} ${l.ref && !opts.some(o => o.v === l.ref) ? 'bg-bad-soft' : ''}`} title={cellErr(3)}>
                        <select aria-label={`${pk} line ${idx + 1} ingredient`} value={l.ref} className={`${inCls} cursor-pointer`} onChange={e => editCell(pk, idx, 3, e.target.value)}>
                          <option value="">— pick —</option>
                          {l.ref && !opts.some(o => o.v === l.ref) && <option value={l.ref}>{l.ref} (not found)</option>}
                          {opts.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
                        </select>
                      </td>
                      <td {...clip.cellProps(r, 4)} className={`border-b border-line-soft p-0 ${tint(4)}`} title={cellErr(4)}>
                        <PartsCell value={l.parts} label={`${pk} line ${idx + 1} parts`} resetKey={clip.resetKey} onCommit={raw => editCell(pk, idx, 4, raw)} />
                      </td>
                      <td className="border-b border-line-soft px-2 text-right">
                        <button type="button" aria-label="Remove this line" title="Remove this line" className="text-xs text-bad opacity-50 hover:opacity-100"
                          onClick={() => setLines(pk, xs => xs.filter((_, i) => i !== idx))}>✕</button>
                      </td>
                    </tr>
                  )
                })}
                {!ls.length && <tr><td colSpan={6} className="border-b border-line-soft px-3 py-2 text-xs text-ink-faint">No ingredients — use + ingredient, or paste a recipe here from Excel.</td></tr>}
                {/* Total under the Parts column, as a spreadsheet would — with how far off 100 it is beside it. */}
                {ls.length > 0 && (
                  <tr>
                    <td colSpan={4} className="border-b border-line px-2 py-1.5 text-right text-xs font-bold uppercase tracking-wide text-ink-faint">Total</td>
                    <td className={`border-b border-line px-2 py-1.5 text-right font-mono font-bold ${isFull(total) ? 'text-good-ink' : 'bg-bad-soft text-bad'}`}>{fmtParts(total)}</td>
                    <td className={`whitespace-nowrap border-b border-line px-2 py-1.5 text-xs font-semibold ${isFull(total) ? 'text-good-ink' : 'text-bad'}`}>
                      {isFull(total) ? '✓ 100' : total > 100 ? `${fmtParts(total - 100)} over — take it off a line` : `${fmtParts(100 - total)} to go — add it to a line`}
                    </td>
                  </tr>
                )}
                {ls.length > 0 && extra > 0 && (
                  <tr>
                    <td colSpan={4} className="border-b border-line px-2 py-1.5 text-right text-xs text-ink-faint">+ Frying / process (on top of the 100)</td>
                    <td className="border-b border-line px-2 py-1.5 text-right font-mono text-ink-soft">{fmtParts(extra)}</td>
                    <td className="border-b border-line" />
                  </tr>
                )}
              </tbody>
            )
          })}
          {!shown.length && <tbody><tr><td colSpan={6} className="px-3 py-4 text-sm text-ink-faint">{products.length ? 'No recipe matches.' : 'No recipes yet.'}</td></tr></tbody>}
        </table>
      </div>
    </div>
  )
}

// Parts: typed freely, checked as it is left (Enter / click away); Esc puts it back.
function PartsCell({ value, label, resetKey, onCommit }: { value: number | ''; label: string; resetKey: number; onCommit: (raw: string) => boolean }) {
  const [draft, setDraft] = useState<string | null>(null)
  const skip = useRef(false)
  useEffect(() => { setDraft(null) }, [resetKey])
  const shownValue = draft ?? (value === '' ? '' : String(value))
  return (
    <input aria-label={label} inputMode="decimal" value={shownValue} placeholder="—"
      className="w-full bg-transparent px-2 py-1.5 text-right font-mono outline-none focus:bg-surface-solid focus:ring-2 focus:ring-inset focus:ring-accent"
      onFocus={() => { if (draft === null) setDraft(value === '' ? '' : String(value)) }}
      onChange={e => setDraft(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur() }
        if (e.key === 'Escape') { skip.current = true; setDraft(null); (e.target as HTMLInputElement).blur() }
      }}
      onBlur={() => {
        if (skip.current) { skip.current = false; return }
        if (draft === null) return
        if (draft === (value === '' ? '' : String(value)) || onCommit(draft)) setDraft(null)
      }} />
  )
}
