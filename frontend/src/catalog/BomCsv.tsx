import { useRef, useState } from 'react'
import { Download, Upload } from 'lucide-react'
import { apiGet, apiPut } from '../api/client'
import { parseCsv, csvCell, unFormula } from '../inventory/RecordGrid'

// Packing BOMs by CSV (Tahsin 2026-11-04): one row per material line — Client SKU, Product, Material, Material ID,
// Category, Qty per unit. Download lists every BOM, plus a blank row for each packed SKU still without one, to fill in.
// Bulk edit: each SKU in the file gets exactly the lines in the file (others untouched), after a preview of every
// change. A material is matched by its Material ID (several share a name, e.g. two "Sharbati 5Kg"), else by name
// when that is unique. The preview applies the server's own rule: labels OR a printed pouch, never both or neither,
// and no blank pouch / jar with a printed pouch.

interface Sku { clientSku: string; productLabel: string; productionMode: string; clientShortName?: string | null; clientName?: string }
interface Material { _id: string; name: string; size?: string; category: string }
interface Line { materialId: string; qty: number }
const HEAD = ['Client SKU', 'Product', 'Client', 'Material', 'Material ID', 'Category', 'Qty per unit']
const LABELS = new Set(['front_label', 'back_label', 'jar_label'])

/** Why a BOM would be refused by the server's packaging rule, or null. */
export function packagingProblem(cats: string[]): string | null {
  const hasLabel = cats.some(c => LABELS.has(c)), hasPrinted = cats.includes('printed_pouch')
  if (hasLabel && hasPrinted) return 'has both labels and a printed pouch — pick one way of packing'
  if (!hasLabel && !hasPrinted) return 'needs labels or a printed pouch'
  if (hasPrinted && cats.some(c => c === 'blank_pouch' || c === 'jar')) return 'has a printed pouch and a blank pouch / jar'
  return null
}

export default function BomCsv({ skus, materials, onDone }: { skus: Sku[]; materials: Material[]; onDone: () => Promise<void> }) {
  const [plan, setPlan] = useState<{ items: { sku: string; label: string; before: Line[]; after: Line[] }[]; errors: string[] } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const matById = new Map(materials.map(m => [m._id, m]))
  const matName = (id: string) => { const m = matById.get(id); return m ? `${m.name}${m.size ? ` ${m.size}` : ''}` : `(unknown ${id})` }
  // One row per client SKU (sibling GSTINs share a SKU code — and its BOM).
  const bySku = new Map<string, Sku>()
  for (const s of skus) if (s.clientSku && !bySku.has(s.clientSku)) bySku.set(s.clientSku, s)

  const loadBoms = async () => new Map((await apiGet<{ items: { productSku: string; lines?: Line[] }[] }>('/materials/boms?lines=1')).items
    .map(b => [b.productSku, b.lines ?? []]))

  const download = async () => {
    setBusy('download'); setMsg(null)
    try {
      const boms = await loadBoms()
      const rows: string[][] = [HEAD]
      for (const s of [...bySku.values()].sort((a, b) => a.productLabel.localeCompare(b.productLabel))) {
        const lines = boms.get(s.clientSku) ?? []
        const client = s.clientShortName || s.clientName || ''
        if (!lines.length) {
          if (s.productionMode !== 'outsourced') rows.push([s.clientSku, s.productLabel, client, '', '', '', ''])   // to fill in
          continue
        }
        for (const l of lines) {
          const m = matById.get(l.materialId)
          rows.push([s.clientSku, s.productLabel, client, m ? matName(l.materialId) : '', l.materialId, m?.category ?? '', String(l.qty)])
        }
      }
      const blob = new Blob(['﻿' + rows.map(r => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' })
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `packing-boms-${new Date().toISOString().slice(0, 10)}.csv`; a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    } catch { setMsg({ text: 'Could not load the BOMs — try again.', bad: true }) } finally { setBusy(null) }
  }

  const read = async (file: File) => {
    setMsg(null); setBusy('read')
    try {
      const grid = parseCsv(await file.text()).map(r => r.map(unFormula))
      const head = (grid[0] ?? []).map(h => h.trim().toLowerCase())
      const at = (n: string) => head.indexOf(n.toLowerCase())
      const [iSku, iMat, iId, iQty] = [at('Client SKU'), at('Material'), at('Material ID'), at('Qty per unit')]
      if (iSku < 0 || iQty < 0 || (iMat < 0 && iId < 0)) { setPlan({ items: [], errors: ['The file needs Client SKU, Material (or Material ID) and Qty per unit columns — start from Download BOMs.'] }); return }
      const errors: string[] = []
      const next = new Map<string, Line[]>()
      grid.slice(1).forEach((line, n) => {
        const where = `Line ${n + 2}`
        const sku = (line[iSku] ?? '').trim()
        const id = iId >= 0 ? (line[iId] ?? '').trim() : ''
        const name = iMat >= 0 ? (line[iMat] ?? '').trim() : ''
        const qtyRaw = (line[iQty] ?? '').trim()
        if (!id && !name && !qtyRaw) return                      // a blank "to fill in" row left blank
        if (!bySku.has(sku)) { errors.push(`${where}: SKU “${sku}” is not in the catalog.`); return }
        let matId = id && matById.has(id) ? id : ''
        if (!matId) {
          const hits = materials.filter(m => m.name.toLowerCase() === name.toLowerCase() || matName(m._id).toLowerCase() === name.toLowerCase())
          if (hits.length === 1) matId = hits[0]._id
          else { errors.push(`${where} (${sku}): ${hits.length ? `“${name}” matches ${hits.length} materials — give its Material ID` : `material “${name || id}” is not on file`}.`); return }
        }
        const qty = Number(qtyRaw.replace(/,/g, ''))
        if (!Number.isFinite(qty) || qty <= 0) { errors.push(`${where} (${sku}): qty “${qtyRaw}” must be a number above 0.`); return }
        const ls = next.get(sku) ?? []
        if (ls.some(l => l.materialId === matId)) { errors.push(`${where} (${sku}): ${matName(matId)} is listed twice — put its total on one line.`); return }
        ls.push({ materialId: matId, qty })
        next.set(sku, ls)
      })
      const boms = await loadBoms()
      const items: { sku: string; label: string; before: Line[]; after: Line[] }[] = []
      for (const [sku, after] of next) {
        const p = packagingProblem(after.map(l => matById.get(l.materialId)?.category ?? ''))
        if (p) { errors.push(`${sku} (${bySku.get(sku)!.productLabel}): ${p} — not changed.`); continue }
        const before = boms.get(sku) ?? []
        const same = before.length === after.length && after.every(a => before.some(b => b.materialId === a.materialId && Number(b.qty) === a.qty))
        if (!same) items.push({ sku, label: bySku.get(sku)!.productLabel, before, after })
      }
      setPlan({ items, errors })
    } catch { setMsg({ text: 'Could not read that file.', bad: true }) } finally { setBusy(null) }
  }

  const apply = async () => {
    if (!plan) return
    setBusy('save')
    const failed: string[] = []
    for (const it of plan.items) {
      try { await apiPut(`/materials/bom/${encodeURIComponent(it.sku)}`, { lines: it.after.map(l => ({ ...l, isDefault: true })) }) }
      catch (e) {
        const m = e instanceof Error ? e.message : ''
        failed.push(`${it.sku}: ${m.includes('ambiguous_packaging_mode') ? 'labels or a printed pouch, not both' : 'not saved'}`)
      }
    }
    const ok = plan.items.length - failed.length
    setPlan(null); setBusy(null)
    await onDone()
    setMsg({ text: `${ok} BOM${ok === 1 ? '' : 's'} saved${failed.length ? ` · ${failed.length} not saved: ${failed.join(' · ')}` : '.'}`, bad: failed.length > 0 })
  }

  const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs font-semibold text-ink hover:bg-surface-alt disabled:opacity-50'
  const fmt = (ls: Line[]) => ls.map(l => `${matName(l.materialId)} × ${l.qty}`).join(' · ')
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-ink-soft">Packing BOMs:</span>
        <button type="button" className={btn} disabled={!!busy} onClick={() => void download()} title="One row per material line; SKUs still needing a BOM come as blank rows to fill in">
          <Download size={13} /> {busy === 'download' ? 'Preparing…' : 'Download BOMs (CSV)'}</button>
        <button type="button" className={btn} disabled={!!busy} onClick={() => fileRef.current?.click()} title="Each SKU in the file gets exactly its lines in the file; you see every change first">
          <Upload size={13} /> {busy === 'read' ? 'Reading…' : 'Bulk edit BOMs (CSV)'}</button>
        <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void read(f) }} />
        {msg && <span role="status" className={`text-xs ${msg.bad ? 'text-warn' : 'text-good'}`}>{msg.text}</span>}
      </div>
      {plan && (
        <div className="space-y-2 rounded-xl border border-accent bg-surface p-3">
          <p className="text-sm font-semibold">{plan.items.length ? `${plan.items.length} BOM${plan.items.length === 1 ? '' : 's'} will change` : 'No BOM changes found in the file'}
            {plan.errors.length > 0 && <span className="text-bad"> · {plan.errors.length} problem{plan.errors.length === 1 ? '' : 's'} (skipped)</span>}</p>
          {plan.errors.length > 0 && <ul className="max-h-40 list-disc overflow-auto pl-5 text-xs text-bad">{plan.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {plan.items.length > 0 && (
            <div className="max-h-80 space-y-2 overflow-auto">
              {plan.items.map(it => (
                <div key={it.sku} className="rounded-lg border border-line px-2 py-1.5 text-xs">
                  <b>{it.label}</b> <span className="text-ink-faint">{it.sku}</span>
                  <p className="text-ink-faint line-through">{fmt(it.before) || '(no BOM)'}</p>
                  <p className="font-semibold">{fmt(it.after)}</p>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            {plan.items.length > 0 && (
              <button type="button" disabled={!!busy} onClick={() => void apply()} className="rounded-lg bg-ink px-3 py-1.5 text-sm font-semibold text-canvas disabled:opacity-50">
                {busy === 'save' ? 'Saving…' : `Save ${plan.items.length} BOM${plan.items.length === 1 ? '' : 's'}`}</button>
            )}
            <button type="button" disabled={busy === 'save'} onClick={() => setPlan(null)} className="px-2 text-sm text-ink-soft underline">Cancel</button>
          </div>
        </div>
      )}
    </div>
  )
}
