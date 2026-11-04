import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Download, Upload } from 'lucide-react'
import { useGridClipboard, type PasteCell } from './useGridClipboard'

// Spreadsheet view of an inventory master — raw, intermediate, packing materials, consumables (Tahsin 2026-11-04).
// Every field is its own column, editable in place: a cell saves on Enter / leaving it (Esc undoes), one field per
// save, through the page's own PATCH (so the server's validation is the only one). Click a heading to sort (again to
// reverse); the search box keeps rows whose text matches every word. Download CSV writes what is shown plus an id
// column; Bulk edit reads such a CSV back, matches rows by id, and shows every change (and every value it cannot
// take) before anything is saved. New rows are added with the page's Add form, not by CSV.

export interface GridCol<T> {
  key: string                     // the field the PATCH body carries
  label: string
  kind: 'text' | 'num' | 'select' | 'readonly'
  width?: string                  // tailwind min-width class
  title?: string                  // heading hover
  options?: Opt[] | ((row: T) => Opt[])     // select: value + label (CSV accepts either); per row when a function
  required?: boolean              // text: never blank
  optional?: boolean              // num: blank clears the field
  get?: (row: T) => unknown       // the value (default row[key]) — readonly display, sort, CSV
  render?: (row: T) => ReactNode  // readonly: custom cell
  normalize?: (raw: string) => string
  validate?: (value: unknown, row: T) => string | null
  toBody?: (value: unknown) => unknown       // what the PATCH sends (e.g. '' vendor → null)
}

type Opt = { v: string; label: string }
type Parsed = { ok: true; value: unknown } | { ok: false; error: string }
const blank = (v: unknown) => v == null || v === ''
const show = (v: unknown) => (blank(v) ? '' : typeof v === 'number' ? String(Math.round(v * 1e6) / 1e6) : String(v))
const same = (a: unknown, b: unknown) => (blank(a) && blank(b)) || (typeof a === 'number' || typeof b === 'number' ? Number(a) === Number(b) : String(a ?? '') === String(b ?? ''))

function valueOf<T>(c: GridCol<T>, row: T): unknown { return c.get ? c.get(row) : (row as any)[c.key] }
function optsOf<T>(c: GridCol<T>, row: T): Opt[] { return typeof c.options === 'function' ? c.options(row) : c.options ?? [] }
function labelOf<T>(c: GridCol<T>, v: unknown, row: T): string { return optsOf(c, row).find(o => o.v === String(v ?? ''))?.label ?? show(v) }

/** A typed-in or CSV value, checked and converted the same way for both. */
export function parseCell<T>(c: GridCol<T>, raw: string, row: T): Parsed {
  let t = raw.trim()
  if (c.normalize) t = c.normalize(t)
  let value: unknown = t
  if (c.kind === 'num') {
    if (t === '') { if (c.optional) value = ''; else return { ok: false, error: `${c.label}: enter a number (0 or more).` } }
    else {
      const n = Number(t.replace(/,/g, ''))
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: `${c.label}: “${raw}” is not a number of 0 or more.` }
      value = n
    }
  } else if (c.kind === 'select') {
    const opts = optsOf(c, row)
    const o = opts.find(x => x.v === t || x.label.toLowerCase() === t.toLowerCase())
    if (!o) {
      if (same(t, valueOf(c, row)) || same(t, labelOf(c, valueOf(c, row), row))) return { ok: true, value: valueOf(c, row) }   // an old value, left as is
      return { ok: false, error: `${c.label}: “${raw}” is not one of ${opts.map(x => x.label).filter(Boolean).join(', ')}.` }
    }
    value = o.v
  } else if (c.required && t === '') return { ok: false, error: `${c.label} cannot be blank.` }
  const bad = c.validate?.(value, row)
  return bad ? { ok: false, error: bad } : { ok: true, value }
}

// ── CSV ──────────────────────────────────────────────────────────────────────
// A cell a spreadsheet would run as a formula (= + - @, tab, CR first) gets a leading ' so it opens as text;
// reading the file back drops that ' again (unFormula). Values here are typed by people, so this is not paranoia.
const FORMULA_START = /^[=+\-@\t\r]/
export const csvCell = (raw: string) => {
  const s = FORMULA_START.test(raw) ? `'${raw}` : raw
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
export const unFormula = (s: string) => (s.startsWith("'") && FORMULA_START.test(s.slice(1)) ? s.slice(1) : s)
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false
  const src = text.replace(/^﻿/, '')
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (q) {
      if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++ } else q = false }
      else cell += ch
    } else if (ch === '"') q = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && src[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += ch
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows.filter(r => r.some(x => x.trim() !== ''))
}

interface Change { field: string; label: string; from: string; to: string; value: unknown }
interface RowPlan<T> { row: T; name: string; changes: Change[] }
interface Plan<T> { rows: RowPlan<T>[]; errors: string[]; ignored: string[] }

export default function RecordGrid<T extends { _id: string }>({ rows: items, cols, nameOf, patch, onSaved, actions, expanded, problem, csvName, noun = 'record' }: {
  rows: T[]
  cols: GridCol<T>[]
  nameOf: (row: T) => string
  patch: (id: string, body: Record<string, unknown>) => Promise<unknown>
  onSaved: (id: string, changes: Record<string, unknown>) => void
  actions?: (row: T) => ReactNode
  expanded?: (row: T) => ReactNode | null          // an extra full-width row under it (e.g. a stock adjustment form)
  problem?: (row: T) => { fields: string[]; text: string } | null   // tints those cells, hover says why
  csvName: string
  noun?: string
}) {
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 }>({ key: cols[0].key, dir: 1 })
  const [cellState, setCellState] = useState<Record<string, 'saving' | 'saved' | { error: string }>>({})
  const [plan, setPlan] = useState<Plan<T> | null>(null)
  const [applying, setApplying] = useState<{ done: number; total: number } | null>(null)
  const [result, setResult] = useState<{ ok: number; failed: string[] } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  // The last paste / cut, so it can be undone: each touched field with the value it had.
  const [undo, setUndo] = useState<{ text: string; before: { id: string; body: Record<string, unknown>; local: Record<string, unknown> }[] } | null>(null)

  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const hay = (r: T) => cols.map(c => (c.kind === 'select' ? labelOf(c, valueOf(c, r), r) : show(valueOf(c, r)))).join(' ').toLowerCase()
    const sc = cols.find(c => c.key === sort.key) ?? cols[0]
    const sv = (r: T) => { const v = valueOf(sc, r); return sc.kind === 'select' ? labelOf(sc, v, r) : v }
    return items.filter(r => words.every(w => hay(r).includes(w))).sort((a, b) => {
      const x = sv(a), y = sv(b)
      if (blank(x)) return blank(y) ? 0 : 1          // blanks last, either direction
      if (blank(y)) return -1
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' })) * sort.dir
    })
  }, [items, q, sort, cols])

  const saveCell = async (row: T, c: GridCol<T>, raw: string): Promise<boolean> => {
    const id = `${row._id}|${c.key}`
    const p = parseCell(c, raw, row)
    if (!p.ok) { setCellState(s => ({ ...s, [id]: { error: p.error } })); return false }
    if (same(p.value, valueOf(c, row))) { setCellState(s => { const { [id]: _, ...rest } = s; return rest }); return true }
    setCellState(s => ({ ...s, [id]: 'saving' }))
    try {
      await patch(row._id, { [c.key]: c.toBody ? c.toBody(p.value) : p.value })
      onSaved(row._id, { [c.key]: blank(p.value) ? undefined : p.value })
      setCellState(s => ({ ...s, [id]: 'saved' }))
      setTimeout(() => setCellState(s => { if (s[id] !== 'saved') return s; const { [id]: _, ...rest } = s; return rest }), 1200)
      return true
    } catch (e) {
      setCellState(s => ({ ...s, [id]: { error: errText(e) } }))
      return false
    }
  }

  // Paste / cut: values land per row (one save per row), checked exactly as typed values are; refused ones turn red.
  const writeCells = async (cells: PasteCell[], how: 'paste' | 'cut') => {
    const byRow = new Map<number, PasteCell[]>()
    for (const x of cells) byRow.set(x.r, [...(byRow.get(x.r) ?? []), x])
    const before: { id: string; body: Record<string, unknown>; local: Record<string, unknown> }[] = []
    let n = 0, bad = 0
    await Promise.all([...byRow].map(async ([ri, list]) => {
      const row = shown[ri]
      if (!row) return
      const body: Record<string, unknown> = {}, local: Record<string, unknown> = {}, prevBody: Record<string, unknown> = {}, prevLocal: Record<string, unknown> = {}
      const ids: string[] = []
      for (const x of list) {
        const c = cols[x.c]
        const id = `${row._id}|${c.key}`
        const p = parseCell(c, x.raw, row)
        if (!p.ok) { bad++; setCellState(s => ({ ...s, [id]: { error: p.error } })); continue }
        const was = valueOf(c, row)
        if (same(p.value, was)) continue
        body[c.key] = c.toBody ? c.toBody(p.value) : p.value
        local[c.key] = blank(p.value) ? undefined : p.value
        prevBody[c.key] = c.toBody ? c.toBody(blank(was) ? '' : was) : (blank(was) ? '' : was)
        prevLocal[c.key] = blank(was) ? undefined : was
        ids.push(id)
      }
      if (!ids.length) return
      setCellState(s => ({ ...s, ...Object.fromEntries(ids.map(i => [i, 'saving' as const])) }))
      try {
        await patch(row._id, body)
        onSaved(row._id, local)
        n += ids.length
        before.push({ id: row._id, body: prevBody, local: prevLocal })
        setCellState(s => ({ ...s, ...Object.fromEntries(ids.map(i => [i, 'saved' as const])) }))
        setTimeout(() => setCellState(s => Object.fromEntries(Object.entries(s).filter(([k, v]) => !(ids.includes(k) && v === 'saved')))), 1500)
      } catch (e) {
        bad += ids.length
        setCellState(s => ({ ...s, ...Object.fromEntries(ids.map(i => [i, { error: errText(e) }])) }))
      }
    }))
    setUndo(before.length ? { text: `${how === 'cut' ? 'Cut' : 'Pasted'} ${n} cell${n === 1 ? '' : 's'}${bad ? ` · ${bad} refused (red — hover for why)` : ''}`, before } : null)
  }
  const undoLast = async () => {
    if (!undo) return
    const list = undo.before
    setUndo(null)
    for (const b of list) {
      try { await patch(b.id, b.body); onSaved(b.id, b.local) } catch { /* the cell keeps the pasted value; it shows */ }
    }
  }
  const clip = useGridClipboard({
    rows: shown.length, cols: cols.length,
    read: (r, c) => { const row = shown[r], col = cols[c]; return col.kind === 'select' ? labelOf(col, valueOf(col, row), row) : show(valueOf(col, row)) },
    editable: (r, c) => !!shown[r] && cols[c].kind !== 'readonly',
    write: writeCells,
  })

  const download = () => {
    const out = [['id', ...cols.map(c => c.label)], ...shown.map(r => [r._id, ...cols.map(c => (c.kind === 'select' ? labelOf(c, valueOf(c, r), r) : show(valueOf(c, r))))])]
    const blob = new Blob(['﻿' + out.map(r => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob); a.download = `${csvName}-${new Date().toISOString().slice(0, 10)}.csv`; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  const readCsv = async (file: File) => {
    setResult(null)
    const grid = parseCsv(await file.text())
    if (grid.length < 2) { setPlan({ rows: [], errors: ['The file has no rows under its heading line.'], ignored: [] }); return }
    const head = grid[0].map(h => h.trim().toLowerCase())
    const idAt = head.indexOf('id')
    if (idAt < 0) { setPlan({ rows: [], errors: ['No “id” column — start from Download CSV, edit, and upload that file.'], ignored: [] }); return }
    const colAt = new Map<number, GridCol<T>>()
    const ignored: string[] = []
    head.forEach((h, i) => {
      if (i === idAt) return
      const c = cols.find(x => x.label.toLowerCase() === h || x.key.toLowerCase() === h)
      if (c && c.kind !== 'readonly') colAt.set(i, c)
      else ignored.push(grid[0][i] + (c ? ' (read-only)' : ''))
    })
    const byId = new Map(items.map(r => [r._id, r]))
    const errors: string[] = []; const rows: RowPlan<T>[] = []
    grid.slice(1).forEach((line, n) => {
      const id = unFormula((line[idAt] ?? '').trim())
      const at = `Line ${n + 2}`
      if (!id) { errors.push(`${at}: no id — new ${noun}s are added with the Add form, not by upload.`); return }
      const row = byId.get(id)
      if (!row) { errors.push(`${at}: id ${id} is not on this page (deleted, or from another list).`); return }
      const changes: Change[] = []
      for (const [i, c] of colAt) {
        const raw = unFormula(line[i] ?? '')
        const p = parseCell(c, raw, row)
        if (!p.ok) { errors.push(`${at} (${nameOf(row)}): ${p.error}`); continue }
        const before = valueOf(c, row)
        if (!same(p.value, before)) changes.push({ field: c.key, label: c.label, from: c.kind === 'select' ? labelOf(c, before, row) : show(before), to: c.kind === 'select' ? labelOf(c, p.value, row) : show(p.value), value: c.toBody ? c.toBody(p.value) : p.value })
      }
      if (changes.length) rows.push({ row, name: nameOf(row), changes })
    })
    setPlan({ rows, errors, ignored })
  }

  const apply = async () => {
    if (!plan) return
    const failed: string[] = []; let ok = 0
    setApplying({ done: 0, total: plan.rows.length })
    for (const [i, r] of plan.rows.entries()) {
      try {
        await patch(r.row._id, Object.fromEntries(r.changes.map(c => [c.field, c.value])))
        onSaved(r.row._id, Object.fromEntries(r.changes.map(c => [c.field, blank(c.value) ? undefined : c.value])))
        ok++
      } catch (e) { failed.push(`${r.name}: ${errText(e)}`) }
      setApplying({ done: i + 1, total: plan.rows.length })
    }
    setApplying(null); setPlan(null); setResult({ ok, failed })
  }

  const changeCount = plan?.rows.reduce((a, r) => a + r.changes.length, 0) ?? 0
  const th = 'sticky top-0 z-20 bg-surface-solid border-b border-line px-2 py-2 text-left text-[10.5px] font-bold uppercase tracking-wide text-ink-faint whitespace-nowrap select-none'
  const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs font-semibold text-ink hover:bg-surface-alt disabled:opacity-50'
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search…" aria-label={`Search ${noun}s`}
          className="w-64 max-w-full rounded-lg border border-line bg-surface px-3 py-1.5 text-sm" />
        <span className="text-xs text-ink-faint">{shown.length === items.length ? `${items.length} ${noun}s` : `${shown.length} of ${items.length}`}</span>
        <span className="flex-1" />
        <button type="button" className={btn} onClick={download} title="The rows shown (search applies), with an id column for bulk edit"><Download size={13} /> Download CSV</button>
        <button type="button" className={btn} onClick={() => fileRef.current?.click()} title="Upload an edited CSV from Download CSV — you see every change before it is saved"><Upload size={13} /> Bulk edit (CSV)</button>
        <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden"
          onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void readCsv(f) }} />
      </div>
      <p className="text-xs text-ink-faint">Click a cell to edit — Enter or click away saves, Esc undoes, ↑ ↓ move rows. Shift-click a second cell to select a block; Ctrl/⌘ C, X, V copy, cut and paste (to and from Excel too). Click a heading to sort.</p>
      {undo && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs">
          <span>{undo.text}</span>
          <button type="button" className="font-bold text-accent-ink underline" onClick={() => void undoLast()}>Undo</button>
          <button type="button" className="text-ink-soft underline" onClick={() => setUndo(null)}>Dismiss</button>
        </div>
      )}

      {result && (
        <div role="status" className={`rounded-lg border px-3 py-2 text-sm ${result.failed.length ? 'border-warn bg-warn-soft' : 'border-good bg-good-soft'}`}>
          Bulk edit: {result.ok} {noun}{result.ok === 1 ? '' : 's'} updated{result.failed.length ? `, ${result.failed.length} failed:` : '.'}
          {result.failed.length > 0 && <ul className="mt-1 list-disc pl-5 text-xs">{result.failed.map(f => <li key={f}>{f}</li>)}</ul>}
          <button type="button" className="ml-2 text-xs underline" onClick={() => setResult(null)}>Dismiss</button>
        </div>
      )}

      {plan && (
        <div className="space-y-2 rounded-xl border border-accent bg-surface p-3">
          <p className="text-sm font-semibold">
            {plan.rows.length ? `${changeCount} change${changeCount === 1 ? '' : 's'} to ${plan.rows.length} ${noun}${plan.rows.length === 1 ? '' : 's'}` : 'No changes found in the file'}
            {plan.errors.length > 0 && <span className="text-bad"> · {plan.errors.length} problem{plan.errors.length === 1 ? '' : 's'} (those values are skipped)</span>}
          </p>
          {plan.ignored.length > 0 && <p className="text-xs text-ink-faint">Not read from the file: {plan.ignored.join(', ')}.</p>}
          {plan.errors.length > 0 && (
            <ul className="max-h-40 list-disc overflow-auto pl-5 text-xs text-bad">{plan.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          )}
          {plan.rows.length > 0 && (
            <div className="max-h-72 overflow-auto rounded-lg border border-line">
              <table className="w-full text-xs">
                <thead><tr className="text-left text-ink-faint"><th className={th}>{noun}</th><th className={th}>Field</th><th className={th}>Now</th><th className={th}>New</th></tr></thead>
                <tbody>
                  {plan.rows.flatMap(r => r.changes.map((c, i) => (
                    <tr key={`${r.row._id}|${c.field}`} className="border-t border-line-soft">
                      <td className="px-2 py-1 font-medium">{i === 0 ? r.name : ''}</td>
                      <td className="px-2 py-1 text-ink-soft">{c.label}</td>
                      <td className="px-2 py-1 font-mono text-ink-faint line-through">{c.from || '—'}</td>
                      <td className="px-2 py-1 font-mono font-bold">{c.to || '—'}</td>
                    </tr>
                  )))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex gap-2">
            {plan.rows.length > 0 && (
              <button type="button" disabled={!!applying} onClick={() => void apply()} className="rounded-lg bg-ink px-3 py-1.5 text-sm font-semibold text-canvas disabled:opacity-50">
                {applying ? `Saving ${applying.done} of ${applying.total}…` : `Save ${changeCount} change${changeCount === 1 ? '' : 's'}`}
              </button>
            )}
            <button type="button" disabled={!!applying} onClick={() => setPlan(null)} className="px-2 text-sm text-ink-soft underline">Cancel</button>
          </div>
        </div>
      )}

      <div ref={clip.box} {...clip.handlers} className="max-h-[70vh] overflow-auto rounded-lg border border-line bg-surface">
        <table className="w-full border-separate border-spacing-0 text-sm tabular-nums">
          <thead>
            <tr>
              {cols.map((c, i) => (
                <th key={c.key} title={c.title} className={`${th} ${c.width ?? ''} ${i === 0 ? 'left-0 z-30 border-r' : ''} ${c.kind === 'num' ? 'text-right' : ''}`}>
                  <button type="button" className="inline-flex items-center gap-1 uppercase hover:text-ink"
                    onClick={() => setSort(s => ({ key: c.key, dir: s.key === c.key ? (s.dir === 1 ? -1 : 1) : 1 }))}>
                    {c.label}<span aria-hidden className={sort.key === c.key ? 'text-ink' : 'opacity-0'}>{sort.dir === 1 ? '▲' : '▼'}</span>
                  </button>
                </th>
              ))}
              {actions && <th className={`${th} right-0 z-30 border-l text-right`}>Actions</th>}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, ri) => {
              const pr = problem?.(r) ?? null
              const extra = expanded?.(r) ?? null
              return [
                <tr key={r._id} className="group">
                  {cols.map((c, i) => {
                    const id = `${r._id}|${c.key}`, st = cellState[id]
                    const err = typeof st === 'object' ? st.error : null
                    const flagged = !!pr && pr.fields.includes(c.key)
                    const picked = clip.multi && clip.inRange(ri, i)
                    const tint = err ? 'bg-bad-soft' : st === 'saved' ? 'bg-good-soft' : st === 'saving' ? 'bg-accent-soft' : picked ? 'bg-accent-soft' : flagged ? 'bg-warn-soft' : ''
                    const base = `border-b border-line-soft p-0 ${i === 0 ? 'sticky left-0 z-10 border-r bg-surface-solid' : ''} ${tint}`
                    if (c.kind === 'readonly') return (
                      <td key={c.key} {...clip.cellProps(ri, i)} className={`${base} whitespace-nowrap px-2 py-1.5 text-ink-soft`}>{c.render ? c.render(r) : show(valueOf(c, r))}</td>
                    )
                    return (
                      <td key={c.key} {...clip.cellProps(ri, i)} className={base} title={err ?? (flagged ? pr!.text : undefined)}>
                        <Cell col={c} opts={optsOf(c, r)} value={c.kind === 'select' ? String(valueOf(c, r) ?? '') : show(valueOf(c, r))} label={`${nameOf(r)}, ${c.label}`}
                          resetKey={clip.resetKey} onCommit={raw => saveCell(r, c, raw)} />
                      </td>
                    )
                  })}
                  {actions && <td className="sticky right-0 z-10 whitespace-nowrap border-b border-l border-line-soft bg-surface-solid px-2 text-right">{actions(r)}</td>}
                </tr>,
                // The panel a row opens stays in view however far the table is scrolled sideways (sticky to the left edge).
                extra && <tr key={`${r._id}-x`}><td colSpan={cols.length + (actions ? 1 : 0)} className="border-b border-line-soft bg-surface-alt p-0">
                  <div className="sticky left-0 w-max max-w-[calc(100vw-3rem)] px-3 py-2">{extra}</div></td></tr>,
              ]
            })}
            {!shown.length && <tr><td colSpan={cols.length + 1} className="px-3 py-4 text-sm text-ink-faint">{items.length ? `No ${noun} matches the search.` : `No ${noun}s yet.`}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : ''
  try { const code = JSON.parse(m)?.error; if (code) return MESSAGES[code] ?? code } catch { /* plain text */ }
  for (const k of Object.keys(MESSAGES)) if (m.includes(k)) return MESSAGES[k]
  return m || 'Could not save — try again.'
}
const MESSAGES: Record<string, string> = {
  invalid_unit: 'Unit must be kg or L.',
  forbidden: 'You do not have permission to edit this.',
  invalid_value: 'That value is not allowed.',
  variety_key_exists: 'That variety key is already used.',
  unknown_our_sku: 'That Our SKU code does not exist — pick one from the list (new codes are added on the card).',
  invalid_our_sku: 'Our SKU codes are letters, digits and dashes, e.g. MS-RAGI-500G.',
  nothing_to_update: 'That value is not allowed.',
}

// One editable cell. Holds its own draft while focused; commits on Enter / blur, Esc puts the saved value back.
function Cell<T>({ col, opts, value, label, resetKey, onCommit }: { col: GridCol<T>; opts: Opt[]; value: string; label: string; resetKey: number; onCommit: (raw: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null)
  // A paste / cut over the grid replaces this cell's value: drop a half-typed draft so leaving the cell can't write it back.
  useEffect(() => { setDraft(null) }, [resetKey])
  const skipBlur = useRef(false)
  const cls = `w-full bg-transparent px-2 py-1.5 outline-none focus:bg-surface-solid focus:ring-2 focus:ring-inset focus:ring-accent ${col.kind === 'num' ? 'text-right font-mono' : ''}`
  if (col.kind === 'select') {
    return (
      <select aria-label={label} value={value} className={`${cls} cursor-pointer`} onChange={e => { void onCommit(e.target.value) }}>
        {!opts.some(o => o.v === value) && <option value={value}>{value ? `${value} (not allowed)` : '—'}</option>}
        {opts.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
      </select>
    )
  }
  const commit = async () => {
    if (draft === null) return
    if (await onCommit(draft)) setDraft(null)
  }
  return (
    <input aria-label={label} value={draft ?? value} inputMode={col.kind === 'num' ? 'decimal' : undefined} className={cls}
      placeholder={col.optional ? '—' : undefined}
      onFocus={() => { if (draft === null) setDraft(value) }}
      onChange={e => setDraft(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur() }
        if (e.key === 'Escape') { skipBlur.current = true; setDraft(null); (e.target as HTMLInputElement).blur() }
      }}
      onBlur={() => { if (skipBlur.current) { skipBlur.current = false; return } void commit() }} />
  )
}
