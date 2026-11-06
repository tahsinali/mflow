import { useCallback, useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { fmtDayMonth } from './dates'
import { errorText } from './view'
import ClosePo from './ClosePo'
import CopyPos from './CopyPos'

// An alert on the PO aggregator (Tahsin 2026-11-06): open POs past their expiry date, to close with a reason. No date
// closes a PO or stops it counting on Dispatch, so these stay until a person decides.
export interface OpenPoRow {
  poNumber: string; clientGstin: string; client: string; target: string | null; expiry: string | null; poExpiry: string | null
  orderedUnits: number; shippedUnits: number; remainingUnits: number
}

/** The expiry on the PO itself when it has one (a client's extension moves only that), else the batch's. */
export const expiryOf = (r: OpenPoRow) => r.poExpiry ?? r.expiry

export function pastExpiryRows(rows: OpenPoRow[], today: string): OpenPoRow[] {
  return rows.filter(r => { const e = expiryOf(r); return r.remainingUnits > 0 && !!e && e < today })
    .sort((a, b) => (expiryOf(a) ?? '').localeCompare(expiryOf(b) ?? '') || a.poNumber.localeCompare(b.poNumber))
}

const n = (x: number) => x.toLocaleString('en-IN')
const keyOf = (r: OpenPoRow) => `${r.poNumber}|${r.clientGstin}`

export default function PastExpiryPos({ today, canClose, onClosed }: { today: string; canClose: boolean; onClosed: (text: string) => void }) {
  const [rows, setRows] = useState<OpenPoRow[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [ticked, setTicked] = useState<string[]>([])
  const load = useCallback(() => {
    apiGet<{ rows: OpenPoRow[] }>('/challans/open-pos').then(r => { setRows(pastExpiryRows(r.rows, today)); setErr(null) }, e => setErr(errorText(e)))
  }, [today])
  useEffect(() => { load() }, [load])

  if (err) return <p className="mt-2 text-xs text-bad">Could not load POs past their expiry: {err}</p>
  if (!rows || !rows.length) return null
  const chosen = rows.filter(r => ticked.includes(keyOf(r)))
  const allTicked = chosen.length === rows.length
  const done = (text: string) => { setTicked([]); load(); onClosed(text) }
  const units = rows.reduce((a, r) => a + r.remainingUnits, 0)

  return (
    <details open className="mt-2 rounded-xl border border-warn bg-warn-soft px-3 py-2 text-xs">
      <summary className="cursor-pointer font-bold text-ink">
        {rows.length} PO{rows.length === 1 ? ' is' : 's are'} past {rows.length === 1 ? 'its' : 'their'} expiry date · {n(units)} packs not shipped
        <span className="ml-2 font-normal text-ink-soft">Close {rows.length === 1 ? 'it' : 'their POs'} if you don't plan to fulfill {rows.length === 1 ? 'it' : 'them'} past expiry. They keep counting until closed.</span>
      </summary>
      {canClose && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 font-bold">
            <input type="checkbox" checked={allTicked} onChange={() => setTicked(allTicked ? [] : rows.map(keyOf))} /> Select all
          </label>
          {chosen.length > 0 && <span className="font-bold">{chosen.length} selected:</span>}
          {chosen.length > 0 && <ClosePo pos={chosen.map(r => ({ poNumber: r.poNumber, clientGstin: r.clientGstin }))} closed={false} onDone={done} />}
        </div>
      )}
      <div className="mt-2 max-h-64 overflow-auto rounded-lg border border-line bg-surface-solid">
        <table className="w-full min-w-[640px] text-left tabular-nums">
          <thead>
            <tr className="text-[11px] font-bold text-ink-soft">
              {canClose && <th className="sticky top-0 bg-surface-solid px-2 py-1.5"><span className="sr-only">Select</span></th>}
              <th className="sticky top-0 bg-surface-solid px-2 py-1.5">PO</th>
              <th className="sticky top-0 bg-surface-solid px-2 py-1.5">Client</th>
              <th className="sticky top-0 bg-surface-solid px-2 py-1.5">Ship date</th>
              <th className="sticky top-0 bg-surface-solid px-2 py-1.5">Expiry</th>
              <th className="sticky top-0 bg-surface-solid px-2 py-1.5 text-right">Ordered</th>
              <th className="sticky top-0 bg-surface-solid px-2 py-1.5 text-right">Shipped</th>
              <th className="sticky top-0 bg-surface-solid px-2 py-1.5 text-right">Not shipped</th>
              {canClose && <th className="sticky top-0 bg-surface-solid px-2 py-1.5"><span className="sr-only">Close</span></th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const e = expiryOf(r)
              return (
                <tr key={keyOf(r)} className="border-t border-line-soft">
                  {canClose && (
                    <td className="px-2 py-1">
                      <input type="checkbox" aria-label={`Select ${r.poNumber}`} checked={ticked.includes(keyOf(r))}
                        onChange={ev => setTicked(ev.target.checked ? [...ticked, keyOf(r)] : ticked.filter(k => k !== keyOf(r)))} />
                    </td>
                  )}
                  <td className="select-text whitespace-nowrap px-2 py-1 font-mono font-bold">{r.poNumber}<span className="font-sans"><CopyPos poNumbers={[r.poNumber]} /></span></td>
                  <td className="px-2 py-1">{r.client}</td>
                  <td className="whitespace-nowrap px-2 py-1">{r.target ? fmtDayMonth(r.target) : '–'}</td>
                  <td className="whitespace-nowrap px-2 py-1">{e ? fmtDayMonth(e) : '–'}</td>
                  <td className="px-2 py-1 text-right">{n(r.orderedUnits)}</td>
                  <td className="px-2 py-1 text-right">{n(r.shippedUnits)}</td>
                  <td className="px-2 py-1 text-right font-bold">{n(r.remainingUnits)}</td>
                  {canClose && <td className="px-2 py-1"><ClosePo pos={[{ poNumber: r.poNumber, clientGstin: r.clientGstin }]} closed={false} onDone={done} /></td>}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </details>
  )
}
