import { useEffect, useMemo, useState } from 'react'
import { apiGet } from '../api/client'
import ChipCarousel, { type Chip } from '../components/ChipCarousel'

// The order book seen through a quality lens. Chips are sales orders — the same axis as Daily Review
// — with batches nested inside, because that is how you ask "where do we stand on what we owe".
//
// Each batch shows its CHECKPOINTS separately rather than one flat verdict: a batch passes several
// gates, each with its own performer and readings, and that is what an auditor traces.

interface Reading { parameter: string; label: string; unit: string; value: number | null; min: number | null; max: number | null; conformance: string }
interface Checkpoint { taskType: string; label: string; note?: string; status: string; performedByName: string | null; completedAt: string | null; readings: Reading[]; outOfSpecCount: number; overrideNote: string | null }
interface Batch { jobId: string; batchCode: string | null; shortId: string | null; product: string; status: string; mfgDate: string | null; checkpoints: Checkpoint[]; outOfSpecCount: number; hasOverride: boolean }
interface Order { soCode: string; clientName: string; product: string; batches: Batch[]; outOfSpecBatches: number; heldBatches: number }
interface Lot { lotId: string; materialName: string; vendorName: string | null; receivedAt: string | null; qtyReceived: number; status: string; moisture: number | null; foreignMatter: number | null; inspectedByName: string | null; awaitingDays: number | null; photos: number }
interface TeamRow { person: string; expected: number; completed: number; pending: number; overdue: number; onTimePct: number | null; medianStartMins: number | null }
interface Drift { vendor: string; lots: number; rejected: number; averages: Record<string, number> }
interface Dash {
  windowDays: number
  orders: Order[]; lots: Lot[]
  team: { rows: TeamRow[]; total: TeamRow }
  drift: Drift[]; flags: any[]
  summary: { batches: number; batchesOutOfSpec: number; overrides: number; awaitingInspection: number; conformancePct: number | null }
}

const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—'

function Card({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="bg-white rounded-lg p-4 shadow-sm">
      <div className="flex items-baseline justify-between gap-2 mb-2">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  )
}

function Kpi({ label, value, tone }: { label: string; value: string | number; tone?: 'bad' | 'good' }) {
  return (
    <div className="border border-gray-200 rounded-lg px-2.5 py-2">
      <p className={`text-lg font-bold tabular-nums ${tone === 'bad' ? 'text-red-600' : tone === 'good' ? 'text-green-700' : 'text-gray-900'}`}>{value}</p>
      <p className="text-[10px] uppercase tracking-wide text-gray-500">{label}</p>
    </div>
  )
}

function ReadingChip({ r }: { r: Reading }) {
  const out = r.conformance === 'out'
  const limit = r.min != null && r.max != null ? `${r.min}–${r.max}` : r.max != null ? `max ${r.max}` : r.min != null ? `min ${r.min}` : null
  return (
    <span className={`text-[11px] rounded px-1.5 py-0.5 border tabular-nums ${
      out ? 'bg-red-50 border-red-300 text-red-700' : 'bg-white border-gray-200 text-gray-700'}`}>
      <span className={out ? 'text-red-600/80' : 'text-gray-400'}>{r.label}</span>{' '}
      {r.value ?? '—'}{r.unit === '%' ? '%' : ''}
      {out && limit ? ` · ${limit}` : ''}
    </span>
  )
}

function BatchBlock({ b }: { b: Batch }) {
  const [open, setOpen] = useState(b.outOfSpecCount > 0 || b.status === 'qc_hold')
  return (
    <div className="border border-gray-200 rounded-lg p-2.5 mb-2 last:mb-0 bg-gray-50">
      <button onClick={() => setOpen(o => !o)} className="w-full text-left">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm font-bold text-gray-900">{b.batchCode ?? b.shortId ?? 'unbatched'}</span>
          {b.outOfSpecCount > 0
            ? <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-red-100 text-red-700">Passed out of spec</span>
            : <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-green-100 text-green-700">In spec</span>}
          {b.status === 'qc_hold' && (
            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700">Held</span>
          )}
          <span className="text-[11px] text-gray-500">
            packed {fmtDate(b.mfgDate)} · {b.checkpoints.length} checkpoint{b.checkpoints.length === 1 ? '' : 's'}
          </span>
          <span className="ml-auto text-[11px] text-blue-600">{open ? 'Hide' : 'Show'}</span>
        </div>
      </button>

      {open && (
        <div className="mt-2 space-y-1.5">
          {b.checkpoints.map((c, i) => (
            <div key={c.taskType} className="flex gap-2 items-baseline border-t border-dashed border-gray-200 pt-1.5 first:border-t-0 first:pt-0">
              <span className="w-36 shrink-0 text-[11px] font-semibold text-gray-800">
                {i + 1} · {c.label}
                {c.note && <span className="block font-normal text-[10px] text-gray-400">{c.note}</span>}
              </span>
              <span className="flex flex-wrap gap-1.5 items-center">
                <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                  c.outOfSpecCount > 0 ? 'bg-red-100 text-red-700'
                    : c.status === 'done' ? 'bg-green-100 text-green-700' : 'bg-gray-200 text-gray-600'}`}>
                  {c.outOfSpecCount > 0 ? 'Out of spec' : c.status === 'done' ? 'Pass' : c.status}
                </span>
                {c.readings.map(r => <ReadingChip key={r.parameter} r={r} />)}
                <span className="text-[11px] text-gray-400">
                  {c.performedByName ?? '—'}{c.completedAt ? ` · ${fmtDate(c.completedAt)}` : ''}
                </span>
              </span>
            </div>
          ))}
          {b.checkpoints.filter(c => c.overrideNote).map(c => (
            <p key={c.taskType} className="text-[11px] text-gray-600 border-t border-gray-200 pt-1.5">
              <b>Override at {c.label}:</b> “{c.overrideNote}”
              <span className="ml-1 text-[10px] px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-600">internal only</span>
            </p>
          ))}
        </div>
      )}
    </div>
  )
}

export default function QualityDashboardPage() {
  const [d, setD] = useState<Dash | null>(null)
  const [days, setDays] = useState(30)
  const [active, setActive] = useState('')
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    setErr(null)
    apiGet<Dash>(`/quality/dashboard?days=${days}`)
      .then(r => { setD(r); setActive(a => a || r.orders[0]?.soCode || '') })
      .catch(() => setErr("Couldn't load the quality dashboard."))
  }, [days])

  const chips: Chip[] = useMemo(() => (d?.orders ?? []).map(o => ({
    key: o.soCode,
    label: `${o.soCode} · ${o.clientName}`,
    meta: o.outOfSpecBatches
      ? `${o.outOfSpecBatches} out of spec`
      : o.heldBatches ? `${o.heldBatches} held` : 'clean',
    tone: o.outOfSpecBatches ? 'bad' : o.heldBatches ? 'warn' : 'default',
  })), [d])

  const order = d?.orders.find(o => o.soCode === active) ?? null
  const awaiting = (d?.lots ?? []).filter(l => l.awaitingDays !== null)

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-4xl mx-auto">
      <div className="flex items-baseline justify-between gap-2">
        <h1 className="font-semibold text-gray-900">Quality</h1>
        <select value={days} onChange={e => setDays(Number(e.target.value))}
          className="border border-gray-200 rounded-lg px-2 py-1 text-xs bg-white">
          {[7, 30, 90].map(n => <option key={n} value={n}>Last {n} days</option>)}
        </select>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {!d && !err && <p className="text-sm text-gray-400">Loading…</p>}

      {d && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <Kpi label="Batches" value={d.summary.batches} />
            <Kpi label="Out of spec" value={d.summary.batchesOutOfSpec} tone={d.summary.batchesOutOfSpec ? 'bad' : undefined} />
            <Kpi label="Overrides" value={d.summary.overrides} tone={d.summary.overrides ? 'bad' : undefined} />
            <Kpi label="In spec" value={d.summary.conformancePct == null ? '—' : `${d.summary.conformancePct}%`}
              tone={d.summary.conformancePct != null && d.summary.conformancePct >= 95 ? 'good' : undefined} />
            <Kpi label="Awaiting inspection" value={d.summary.awaitingInspection}
              tone={d.summary.awaitingInspection ? 'bad' : undefined} />
          </div>

          {chips.length > 0 ? (
            <ChipCarousel chips={chips} activeKey={active} onSelect={setActive}>
              {order && (
                <div>
                  <div className="flex items-center gap-2 flex-wrap mb-2">
                    <span className="text-sm font-bold text-gray-900">{order.soCode}</span>
                    <span className="text-xs text-gray-500">{order.clientName} · {order.product}</span>
                    {order.outOfSpecBatches > 0 && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-red-100 text-red-700">
                        {order.outOfSpecBatches} of {order.batches.length} out of spec
                      </span>
                    )}
                  </div>
                  {order.batches.map(b => <BatchBlock key={b.jobId} b={b} />)}
                </div>
              )}
            </ChipCarousel>
          ) : (
            <Card title="Orders"><p className="text-sm text-gray-400">No production in this window.</p></Card>
          )}

          <Card title="Grain lots — inspection status"
            right={awaiting.length ? <span className="text-[11px] text-amber-700">{awaiting.length} awaiting</span> : undefined}>
            {!d.lots.length && <p className="text-sm text-gray-400">No grain lots.</p>}
            {!!d.lots.length && (
              <div className="overflow-x-auto">
                <table className="w-full text-xs tabular-nums">
                  <thead><tr className="text-[10px] uppercase tracking-wide text-gray-500 text-left">
                    <th className="pb-1">Lot</th><th className="pb-1">Material</th><th className="pb-1">Vendor</th>
                    <th className="pb-1">Received</th><th className="pb-1">Moisture</th><th className="pb-1">Foreign</th><th className="pb-1">Status</th>
                  </tr></thead>
                  <tbody>
                    {d.lots.slice(0, 25).map(l => (
                      <tr key={l.lotId} className="border-t border-gray-100">
                        <td className="py-1.5 font-semibold text-gray-800">{l.lotId}</td>
                        <td className="py-1.5">{l.materialName}</td>
                        <td className="py-1.5 text-gray-500">{l.vendorName ?? '—'}</td>
                        <td className="py-1.5 text-gray-500">{fmtDate(l.receivedAt)}</td>
                        <td className="py-1.5">{l.moisture ?? '—'}</td>
                        <td className="py-1.5">{l.foreignMatter ?? '—'}</td>
                        <td className="py-1.5">
                          {l.awaitingDays !== null
                            ? <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700">Awaiting · {l.awaitingDays}d</span>
                            : l.status === 'closed'
                              ? <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-red-100 text-red-700">Rejected</span>
                              : <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-green-100 text-green-700">Released</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!!awaiting.length && (
              <p className="mt-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5">
                Uninspected grain is not on-hand — it cannot be milled.{' '}
                {(() => {
                  const oldest = Math.max(...awaiting.map(l => l.awaitingDays ?? 0))
                  return oldest === 0
                    ? <>The oldest arrived <b>today</b>.</>
                    : <>The oldest has been waiting <b>{oldest} day{oldest === 1 ? '' : 's'}</b>.</>
                })()}
              </p>
            )}
          </Card>

          <Card title="Quality team — expected vs done, on time">
            <div className="overflow-x-auto">
              <table className="w-full text-xs tabular-nums">
                <thead><tr className="text-[10px] uppercase tracking-wide text-gray-500 text-left">
                  <th className="pb-1">Person</th><th className="pb-1">Expected</th><th className="pb-1">Done</th>
                  <th className="pb-1">Pending</th><th className="pb-1">Overdue</th><th className="pb-1">On time</th><th className="pb-1">To start</th>
                </tr></thead>
                <tbody>
                  {d.team.rows.map(r => (
                    <tr key={r.person} className="border-t border-gray-100">
                      <td className="py-1.5 text-gray-800">{r.person}</td>
                      <td className="py-1.5">{r.expected}</td>
                      <td className="py-1.5">{r.completed}</td>
                      <td className="py-1.5">{r.pending}</td>
                      <td className={`py-1.5 ${r.overdue ? 'text-red-600 font-medium' : ''}`}>{r.overdue}</td>
                      <td className="py-1.5">{r.onTimePct == null ? '—' : `${r.onTimePct}%`}</td>
                      <td className="py-1.5">{r.medianStartMins == null ? '—' : `${r.medianStartMins}m`}</td>
                    </tr>
                  ))}
                  {!d.team.rows.length && <tr><td colSpan={7} className="py-2 text-gray-400">No QC tasks in this window.</td></tr>}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="Vendor drift — grain readings">
            {!d.drift.length && <p className="text-sm text-gray-400">No grain received in this window.</p>}
            {d.drift.map(v => (
              <div key={v.vendor} className="border-t border-gray-100 py-1.5 first:border-t-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm text-gray-800">{v.vendor}</span>
                  <span className="text-[11px] text-gray-500">{v.lots} lot(s)</span>
                  {v.rejected > 0 && (
                    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-red-100 text-red-700">{v.rejected} rejected</span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5 mt-1">
                  {Object.entries(v.averages).map(([k, avg]) => (
                    <span key={k} className="text-[11px] bg-gray-100 text-gray-700 rounded px-1.5 py-0.5 tabular-nums">
                      <span className="text-gray-400">{k}</span> {avg}
                    </span>
                  ))}
                  {!Object.keys(v.averages).length && <span className="text-[11px] text-gray-400">no readings recorded</span>}
                </div>
              </div>
            ))}
          </Card>

          <Card title="Open quality flags">
            {!d.flags.length && <p className="text-sm text-gray-400">None open.</p>}
            {d.flags.map((f: any) => (
              <p key={f._id} className="text-xs text-gray-700 border-t border-gray-100 py-1.5 first:border-t-0">
                <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full mr-1.5 ${
                  f.severity === 'critical' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
                  {f.type}
                </span>
                {f.message}
              </p>
            ))}
          </Card>
        </>
      )}
    </div>
  )
}
