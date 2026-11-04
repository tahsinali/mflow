import type { GridCol } from './RecordGrid'

// Columns every inventory master shares (raw, intermediate, packing, consumables), so the four grids read alike.

type Stocked = { onHand?: number; status?: string; parLevel?: number; amberThreshold?: number; redThreshold?: number }

const DOT: Record<string, string> = { ok: 'bg-good', amber: 'bg-warn', red: 'bg-bad', out: 'bg-bad' }
const STATUS_WORD: Record<string, string> = { ok: 'OK', amber: 'Low', red: 'Critical', out: 'Out' }

export function onHandCol<T extends Stocked>(unitOf?: (row: T) => string): GridCol<T> {
  return {
    key: 'onHand', label: 'On hand', kind: 'readonly', width: 'min-w-[6.5rem]', title: 'Stock now — to check the thresholds against',
    render: r => (
      <span className="inline-flex items-center gap-1.5 font-mono" title={r.status ? `Stock: ${STATUS_WORD[r.status] ?? r.status}` : undefined}>
        {r.status && <i className={`inline-block h-2 w-2 rounded-full ${DOT[r.status] ?? 'bg-line'}`} />}
        {(Math.round((r.onHand ?? 0) * 1000) / 1000).toLocaleString('en-IN')}{unitOf ? ` ${unitOf(r)}` : ''}
      </span>
    ),
  }
}

export function thresholdCols<T>(opts: { orderMultiple?: boolean; leadTime?: boolean } = {}): GridCol<T>[] {
  return [
    { key: 'parLevel', label: 'Par', kind: 'num', width: 'min-w-[5rem]', title: 'Reorder up to this level' },
    { key: 'amberThreshold', label: 'Amber', kind: 'num', width: 'min-w-[5rem]', title: 'Shows Low at or below this' },
    { key: 'redThreshold', label: 'Red', kind: 'num', width: 'min-w-[5rem]', title: 'Shows Critical at or below this' },
    ...(opts.orderMultiple === false ? [] : [{ key: 'orderMultiple', label: 'Order mult.', kind: 'num' as const, width: 'min-w-[5.5rem]',
      title: 'Suggested orders round up to a whole number of these — the pack size you buy' }]),
    ...(opts.leadTime === false ? [] : [{ key: 'leadTimeDays', label: 'Lead (d)', kind: 'num' as const, width: 'min-w-[4.5rem]', title: 'Days from order to delivery' }]),
  ]
}

export function vendorCol<T>(vendors: { _id: string; name: string }[]): GridCol<T> {
  return {
    key: 'preferredVendorId', label: 'Vendor', kind: 'select', width: 'min-w-[10rem]',
    options: [{ v: '', label: '' }, ...vendors.map(v => ({ v: v._id, label: v.name }))],
    toBody: v => (v ? v : null),
  }
}

/** A threshold set that cannot work as entered: which cells to tint, and why. */
export function thresholdProblem(m: Stocked): { fields: string[]; text: string } | null {
  const par = m.parLevel ?? 0, amber = m.amberThreshold ?? 0, red = m.redThreshold ?? 0
  if (red > amber && amber > 0) return { fields: ['amberThreshold', 'redThreshold'], text: 'Red is above amber — Low would never show.' }
  if (par > 0 && amber > par) return { fields: ['parLevel', 'amberThreshold'], text: 'Amber is above par — it would show Low while stock is full.' }
  if (par === 0 && (amber > 0 || red > 0)) return { fields: ['parLevel'], text: 'Par is 0 while amber / red are set — there is no level to reorder up to.' }
  return null
}

/** The row with its stock status recomputed from its (possibly just edited) thresholds — as the server's evaluateStatus. */
export function restatus<T extends Stocked>(r: T): T {
  if (r.onHand == null) return r
  const oh = r.onHand
  return { ...r, status: oh <= 0 ? 'out' : oh <= (r.redThreshold ?? 0) ? 'red' : oh <= (r.amberThreshold ?? 0) ? 'amber' : 'ok' }
}
