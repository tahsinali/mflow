import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, Cell, LabelList,
} from 'recharts'
import { Upload, X, Sparkles, RefreshCw, FileText } from 'lucide-react'
import Card from '../ui/Card'
import SegmentedControl from '../ui/SegmentedControl'
import { useChartTheme } from '../ui/chartTheme'
import { useStickyState } from '../hooks/useStickyState'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import {
  downloadPdf, fetchAnalytics, fetchCoverage, fetchInsights, fetchProductRows, makeInsights, uploadCsv,
  type Analytics, type Channel, type Coverage, type GrowthStatus, type Insights, type ProductStat, type EdgeTotals, type RecentTotals,
  type SaleRow, type UploadResult,
} from './api'

// Sell-through reported BY a sales channel (FirstClub, Blinkit), one channel at a time, analysed on its own terms — this page
// deliberately joins nothing from our POs, jobs or dispatch.
//
// Two things it must keep saying honestly:
//  1. GMV is the CHANNEL'S value, NOT our revenue, and it means different things per channel (see
//     CHANNELS). Every ₹ on this page is labelled "GMV" and the header says what it is once, plainly.
//     That difference is also why there is no combined view: the two ₹ figures do not add up.
//  2. Rows are grouped by product NAME, not by the channel's listing id, because the channel re-lists
//     one product under a fresh id over time. A product showing >1 listing id gets a "relisted" chip
//     so the grouping is visible rather than magic.

const CHANNELS: Record<Channel, { name: string; source: string; gmvNote: string; gmvTile: string }> = {
  firstclub: {
    name: 'FirstClub', source: 'from their own MTD report',
    gmvNote: 'GMV is their retail value to the shopper — not our revenue.', gmvTile: 'GMV (retail)',
  },
  blinkit: {
    name: 'Blinkit', source: 'pulled every morning from their partner portal',
    gmvNote: 'GMV is packs × MRP, before any discount — not what shoppers paid, and not our revenue.', gmvTile: 'GMV (at MRP)',
  },
}

const MEASURES = { units: 'Units', gmv: 'GMV' } as const
// Lower-cased forms for running text. 'GMV' is an acronym and stays upper-case — MEASURES[m]
// .toLowerCase() would render "Daily gmv".
const MEASURE_INLINE = { units: 'units', gmv: 'GMV' } as const
type Measure = keyof typeof MEASURES

// Chart grain. Day keeps the city stack; week/month aggregate into calendar periods and carry a
// change figure. Growth is always computed on units/DAY, never on period totals — a clipped first
// week or a mid-flight month otherwise reads as a crash that never happened.
const GRAINS = { day: 'Day', week: 'Week', month: 'Month' } as const
type Grain = keyof typeof GRAINS

const u = (n: number) => Math.round(n).toLocaleString('en-IN')
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const money = (n: number) => (n >= 1e5 ? `₹${(n / 1e5).toFixed(1)}L` : rupees(n))
// Axis ticks must all wear the SAME unit — money()'s ₹1L switch is right for a single tile but on an
// axis it prints "₹90,000" directly under "₹1.4L", which reads as two different scales. Thousands
// carry the whole realistic range here without ever changing unit mid-axis.
const axisRupees = (n: number) => (n === 0 ? '₹0' : n >= 1000 ? `₹${Math.round(n / 1000)}k` : `₹${Math.round(n)}`)
const pct1 = (n: number) => `${(n * 100).toFixed(1)}%`
const fmtDay = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
const measureValue = (m: Measure, units: number, gmv: number) => (m === 'units' ? units : gmv)
const signed = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(n <= -10 || n >= 10 ? 0 : 1)}%`
const growthTone = (n: number | null) =>
  n === null ? 'text-ink-faint' : n > 0 ? 'text-good' : n < 0 ? 'text-bad' : 'text-ink-soft'

const fmtMeasure = (m: Measure, v: number) => (m === 'units' ? `${u(v)} u` : rupees(v))

// Product names carry a long brand prefix the channel repeats on every listing; strip it for display
// so the table reads as products rather than as 32 rows starting with the same three words.
const shortName = (s: string) => s.replace(/^Mill Story\s+(Mill Story\s+)?/i, '').trim() || s

function Tile({ label, value, sub }: { label: string; value: string; sub?: React.ReactNode }) {
  return (
    <Card className="px-4 py-3">
      <p className="text-[11px] font-bold uppercase tracking-wide text-ink-faint">{label}</p>
      <p className="mt-1 text-2xl font-bold text-ink tabular-nums">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-ink-soft">{sub}</p>}
    </Card>
  )
}

// "+12% vs previous 7 days", or why there is no figure. Never 0% for "nothing to compare".
function ChangeLine({ pct, days }: { pct: number | null | undefined; days: number | null }) {
  if (!days) return <>all time — nothing before to compare</>
  if (pct === undefined) return <>comparing…</>
  if (pct === null) return <>nothing sold in the previous {days} days</>
  return <><span className={growthTone(pct)}>{signed(pct)}</span> vs previous {days} days</>
}

// Tooltip for a week/month bar. The bar's label already carries the period total, so the tooltip
// carries the rates: daily units AND daily GMV whichever measure is on screen, then the change on the
// chosen measure. It still states the denominator — a clipped period's total is not comparable to a
// whole one. recharts injects active/payload untyped; `measure` is ours and stays typed.
function PeriodTooltip({ active, payload, measure }: {
  active?: boolean; payload?: any[]; measure: Measure
}) {
  if (!active || !payload?.length) return null
  const d = payload[0].payload
  return (
    <div className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs shadow-sm">
      <p className="font-medium text-ink">{d.label}{!d.complete && <span className="text-warn"> · partial</span>}</p>
      <p className="text-ink-soft">{fmtMeasure(measure, d.value)} over {d.days} day{d.days === 1 ? '' : 's'}</p>
      <p className="text-ink-soft">{u(d.unitsPerDay)} units/day</p>
      <p className="text-ink-soft">{rupees(d.gmvPerDay)} GMV/day</p>
      {d.changePct !== null && (
        <p className={growthTone(d.changePct)}>
          {signed(d.changePct)} vs previous, on {MEASURE_INLINE[measure]}/day
        </p>
      )}
    </div>
  )
}

// The Units/GMV switch, placed on each section it changes.
function MeasureToggle({ value, onChange }: { value: Measure; onChange: (v: Measure) => void }) {
  return (
    <SegmentedControl
      options={(['units', 'gmv'] as Measure[]).map(k => ({ value: k, label: MEASURES[k] }))}
      value={value} onChange={v => onChange(v as Measure)}
    />
  )
}

// A growth cell. A bare "—" told the reader that a brand-new launch and a product dead for months
// were the same thing; each no-percentage case now says which it is.
const STATUS_LABEL: Record<Exclude<GrowthStatus, 'change'>, string> = {
  new: 'new', resumed: 'back', dormant: 'dormant', no_prior: 'no prior',
}
const STATUS_TONE: Record<Exclude<GrowthStatus, 'change'>, string> = {
  new: 'bg-accent-soft text-accent',
  resumed: 'bg-good-soft text-good',
  dormant: 'bg-line text-ink-faint',
  // Deliberately the flattest of the four: it is a statement about our own record, not about the
  // product, and it should not read as a verdict on anything.
  no_prior: 'bg-surface-alt text-ink-faint',
}
const STATUS_HELP: Record<Exclude<GrowthStatus, 'change'>, string> = {
  new: 'First sales in the latest period — no prior period to compare against',
  resumed: 'Sold before, went quiet, selling again — the previous period was empty',
  dormant: 'No sales in the latest period or the one before it',
  no_prior: 'We hold less than two of these periods for the channel — there is no earlier one to compare against',
}
function GrowthCell({ pct, status, lastSale, period, measure }: {
  pct: number | null; status: GrowthStatus; lastSale: string; period: string; measure: Measure
}) {
  if (status === 'change' && pct !== null) {
    return (
      <td className={`px-3 py-2 text-right tabular-nums font-medium ${growthTone(pct)}`}
          title={`Latest ${period} vs the one before, on ${MEASURE_INLINE[measure]}/day — across all data`}>
        {signed(pct)}
      </td>
    )
  }
  const k = (status === 'change' ? 'dormant' : status) as Exclude<GrowthStatus, 'change'>
  return (
    <td className="px-3 py-2 text-right">
      <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${STATUS_TONE[k]}`}
            title={`${STATUS_HELP[k]}${k === 'dormant' && lastSale ? ` · last sold ${fmtDay(lastSale)}` : ''}`}>
        {STATUS_LABEL[k]}
      </span>
    </td>
  )
}

// "Change since <start>": the last 4 weeks against the first 4, as plain totals. The hover shows both
// totals and their dates, so the figure can be checked by hand — which is why it replaced a fitted
// trend line (2026-10-27).
type EdgeWindows = Analytics['edgeWindows']
const span = (w: { from: string; to: string }) => `${fmtDay(w.from)} – ${fmtDay(w.to)}`
function SinceStartCell({ pct, edge, windows, measure }: {
  pct: number | null; edge: EdgeTotals | null; windows: EdgeWindows; measure: Measure
}) {
  const fmt = (v: number) => (measure === 'gmv' ? rupees(v) : `${u(v)} units`)
  const title = !windows || !edge
    ? 'Under 8 weeks of sales — no separate first and last 4 weeks to compare'
    : `Last 4 weeks (${span(windows.last)}): ${fmt(measure === 'gmv' ? edge.lastGmv : edge.lastUnits)}`
      + ` vs first 4 weeks (${span(windows.first)}): ${fmt(measure === 'gmv' ? edge.firstGmv : edge.firstUnits)}`
      + (pct === null ? ' — nothing sold in the first 4 weeks, so no % (launched since)' : '')
  if (pct === null) return <td className="px-3 py-2 text-right text-ink-faint" title={title}>—</td>
  return <td className={`px-3 py-2 text-right tabular-nums font-medium ${growthTone(pct)}`} title={title}>{signed(pct)}</td>
}

// The shape behind that number. Scaled to the product's OWN maximum, so the line shows direction
// rather than size — a product selling 3/day and one selling 300/day are both legible. Zero weeks
// are drawn on the floor, not skipped, so a gap in selling reads as a gap.
function Sparkline({ values, labels }: { values: number[]; labels: string[] }) {
  const W = 62, H = 18, PAD = 1.5
  if (values.length < 2) return <td className="px-3 py-2 text-right text-ink-faint">—</td>
  const max = Math.max(...values)
  const x = (i: number) => PAD + (i * (W - 2 * PAD)) / (values.length - 1)
  const y = (v: number) => H - PAD - (max > 0 ? (v / max) * (H - 2 * PAD) : 0)
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  const last = values.length - 1
  const title = values.map((v, i) => `${labels[i] ?? `wk ${i + 1}`}: ${v.toFixed(1)}/day`).join('\n')
  return (
    <td className="px-3 py-2">
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" aria-hidden>
        <title>{title}</title>
        <path d={d} fill="none" stroke="currentColor" strokeWidth={1.25}
          strokeLinejoin="round" strokeLinecap="round" className="text-ink-soft" />
        <circle cx={x(last)} cy={y(values[last])} r={1.8} className="fill-ink" />
      </svg>
    </td>
  )
}

// Table sorting. `key` is a column id; city columns are 'city:BLR' etc. so the dynamic columns sort
// through the same path as the fixed ones.
type SortDir = 'asc' | 'desc'
// The value/share/per-day/city columns hold whichever measure is on screen, so they sort by it too —
// otherwise the GMV view would list GMV numbers in units order.
const sortValue = (p: ProductStat, key: string, m: Measure): number | string | null => {
  if (key === 'product') return p.productName.toLowerCase()
  // The tables are built on the last 30 days (2026-10-27): lifetime totals answered "what did this
  // make since June", and this page is for "what is moving now".
  if (key === 'recent30' || key === 'share30') return m === 'gmv' ? p.recent.gmv30 : p.recent.units30
  if (key === 'recent7') return m === 'gmv' ? p.recent.gmv7 : p.recent.units7
  if (key === 'wow') return m === 'gmv' ? p.gmvWowPct : p.wowPct
  if (key === 'mom') return m === 'gmv' ? p.gmvMomPct : p.momPct
  if (key === 'trend') return m === 'gmv' ? p.gmvSinceStartPct : p.sinceStartPct
  if (key === 'avgPrice') return p.recent.units30 ? p.recent.gmv30 / p.recent.units30 : null
  if (key.startsWith('city:')) {
    const c = p.recent.cities30.find(x => x.city === key.slice(5))
    return c ? measureValue(m, c.units, c.gmv) : 0
  }
  return null
}

// A sortable header cell. Numeric columns open descending (the interesting end first); the product
// name opens ascending.
function SortHeader({ id, label, sub, align = 'right', sort, dir, onSort }: {
  id: string; label: string; align?: 'left' | 'right'
  /** A second, normal-case line under the label — e.g. the dates a column covers. */
  sub?: string
  sort: string; dir: SortDir; onSort: (id: string) => void
}) {
  const active = sort === id
  return (
    <th className={`px-3 py-2 font-bold ${align === 'left' ? 'text-left px-4' : 'text-right'}`}
        aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" onClick={() => onSort(id)}
        className={`inline-flex items-center gap-1 uppercase tracking-wide hover:text-ink ${active ? 'text-ink' : ''} ${align === 'right' ? 'flex-row-reverse' : ''}`}>
        <span>{label}</span>
        {/* The caret shows only on the active column — an arrow on every header is noise, and a
            neutral placeholder reads as "sorted" at a glance. */}
        <span className={active ? 'opacity-100' : 'opacity-0'} aria-hidden>{dir === 'asc' ? '▲' : '▼'}</span>
      </button>
      {sub && <span className="block text-[10px] font-normal normal-case tracking-normal text-ink-faint">{sub}</span>}
    </th>
  )
}

// The AI note. Bullets come back as "- " lines; render them as a real list.
function InsightCard({ data, busy, onRun, scopeBar, pdf }: {
  data: Insights | null; busy: boolean; onRun: () => void
  scopeBar: React.ReactNode
  pdf: { busy: boolean; failed: boolean; onClick: () => void }
}) {
  const bullets = (data?.text ?? '').split('\n').map(l => l.replace(/^\s*[-•]\s*/, '').trim()).filter(Boolean)
  return (
    <Card className="mb-4 px-4 py-4">
      <div className="mb-2 flex items-start justify-between gap-3">
        <h2 className="flex items-center gap-1.5 text-sm font-bold text-ink">
          <Sparkles size={15} className="text-accent" />What this says
        </h2>
        <div className="flex flex-wrap items-center justify-end gap-2">
        {scopeBar}
        {/* The PDF is the full report for THIS section's dates and city, with this note in it. */}
        <button type="button" onClick={pdf.onClick} disabled={pdf.busy || !!data?.empty}
          className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[11px] font-bold text-ink-soft hover:text-ink disabled:opacity-50">
          <FileText size={12} /> {pdf.busy ? 'Building…' : 'PDF'}
        </button>
        <button type="button" onClick={onRun} disabled={busy || !!data?.empty}
          className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[11px] font-bold text-ink-soft hover:text-ink disabled:opacity-50">
          <RefreshCw size={12} className={busy ? 'animate-spin' : ''} />
          {busy ? 'Thinking…' : data?.text ? 'Refresh' : 'Generate'}
        </button>
        </div>
      </div>
      {pdf.failed && <p className="mb-2 text-xs text-bad">Could not build the PDF.</p>}
      {data?.empty && <p className="text-sm text-ink-soft">No sales in this range — widen the dates or pick another city.</p>}

      {busy && !bullets.length && <p className="text-sm text-ink-soft">Reading the numbers…</p>}
      {!busy && !bullets.length && !data?.empty && <p className="text-sm text-ink-soft">No note yet for this view.</p>}
      {!!bullets.length && (
        <ul className="list-disc space-y-1 pl-4 text-sm leading-snug text-ink">
          {bullets.map((b, i) => <li key={i}>{b}</li>)}
        </ul>
      )}

      {data?.stale && !!bullets.length && !busy && (
        // Say it rather than silently refreshing: the reader should know the prose describes
        // numbers that have since moved.
        <p className="mt-2 text-xs text-warn">Written before the latest data landed — refresh to bring it up to date.</p>
      )}
      {data?.generatedAt && !busy && (
        <p className="mt-2 text-[11px] text-ink-faint">
          {data.fromModel === false && 'Plain summary (AI unavailable) · '}
          Written from the figures on this page — every number here is computed, not estimated.
        </p>
      )}
    </Card>
  )
}

// Crosshair tooltip for the daily chart. Shows both cities plus the day's total, so the stack is
// readable without decoding segment heights.
function DayTooltip({ active, payload, label, measure, cities }: any) {
  if (!active || !payload?.length) return null
  const total = cities.reduce((s: number, c: string) => s + (payload.find((p: any) => p.dataKey === c)?.value ?? 0), 0)
  return (
    <div className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs shadow-sm">
      <p className="font-medium text-ink">{fmtDay(label)}</p>
      {payload.map((p: any) => (
        <p key={p.dataKey} className="text-ink-soft">
          <span className="mr-1 inline-block h-2 w-2 rounded-sm align-middle" style={{ background: p.color }} />
          {p.dataKey}: {fmtMeasure(measure, p.value)}
        </p>
      ))}
      {cities.length > 1 && <p className="mt-0.5 border-t border-line pt-0.5 font-medium text-ink">Total {fmtMeasure(measure, total)}</p>}
    </div>
  )
}

// Date-range presets. The window is anchored on the last day we actually hold data for, not on
// today — FirstClub's report arrives in batches, so anchoring on today would silently shrink
// "last 7 days" to whatever slice of it has landed.
const RANGE_PRESETS = [
  { value: 'all', label: 'All time', days: 0 },
  { value: '7', label: 'Last 7 days', days: 7 },
  { value: '15', label: 'Last 15 days', days: 15 },
  { value: '30', label: 'Last 30 days', days: 30 },
  { value: '60', label: 'Last 60 days', days: 60 },
  { value: '90', label: 'Last 90 days', days: 90 },
  { value: 'custom', label: 'Custom range', days: 0 },
] as const

const iso = (d: Date) => d.toISOString().slice(0, 10)

// `days` inclusive of the anchor day, clamped to the data we hold on the near end.
function presetRange(days: number, coverage: Coverage | null): { from: string; to: string } | null {
  const anchor = coverage?.to || iso(new Date())
  const end = new Date(`${anchor}T12:00:00Z`)
  const start = new Date(end.getTime() - (days - 1) * 86400000)
  const startIso = iso(start)
  const covFrom = coverage?.from
  return { from: covFrom && covFrom > startIso ? covFrom : startIso, to: anchor }
}

// ---- Per-section scope -------------------------------------------------------------------------
// Every section carries its OWN date range and city, beside it (2026-10-27): one filter bar at the
// top of a long page read as if it governed everything, and scrolling up to check it was useless.
type Scope = { channel: Channel; from?: string; to?: string; city?: string }

// Sections that happen to share a scope share one request. Keyed by `version` too, so an upload
// (which bumps it) refetches everything.
const analyticsCache = new Map<string, Promise<Analytics>>()
function useAnalytics(scope: Scope | null, version: number): { data: Analytics | null; failed: boolean } {
  const key = scope ? `${scope.channel}|${version}|${scope.from ?? ''}|${scope.to ?? ''}|${scope.city ?? ''}` : ''
  const [state, setState] = useState<{ key: string; data: Analytics | null; failed: boolean } | null>(null)
  useEffect(() => {
    if (!scope) return
    let p = analyticsCache.get(key)
    if (!p) {
      p = fetchAnalytics(scope)
      analyticsCache.set(key, p)
      p.catch(() => analyticsCache.delete(key))
    }
    let cancelled = false
    p.then(d => { if (!cancelled) setState({ key, data: d, failed: false }) })
      .catch(() => { if (!cancelled) setState({ key, data: null, failed: true }) })
    return () => { cancelled = true }
  }, [key])   // eslint-disable-line react-hooks/exhaustive-deps -- `key` encodes the whole scope
  return state?.key === key ? { data: state.data, failed: state.failed } : { data: null, failed: false }
}

interface SectionScope {
  preset: string; setPreset: (v: string) => void
  from: string; setFrom: (v: string) => void
  to: string; setTo: (v: string) => void
  city: string; setCity: (v: string) => void
  /** false = all time, city only — no date picker. */
  withDates: boolean
  /** null until the dates can be worked out (a "last N days" preset waits for coverage). */
  scope: Scope | null
}
// A preset derives its dates from the newest day we HOLD, not from today — reports arrive weekly,
// so "last 30 days" anchored on today would always include a week of nothing.
// Only the tiles, Gaining/Slowing and the AI note pick dates (2026-10-27): the tables and charts are
// read all-time, since WoW, MoM and the trend line already say what moved recently.
function useSectionScope(channel: Channel, section: string, coverage: Coverage | null, defaultPreset: string, withDates = true): SectionScope {
  // Remembered per channel: the two name their cities differently (BLR vs BENGALURU), so a city carried
  // across would match nothing. FirstClub keeps the original keys.
  const key = channel === 'firstclub' ? section : `${channel}.${section}`
  const [preset, setPreset] = useStickyState(`channelSales.${key}.preset`, defaultPreset)
  const [from, setFrom] = useStickyState(`channelSales.${key}.from`, '')
  const [to, setTo] = useStickyState(`channelSales.${key}.to`, '')
  const [city, setCity] = useStickyState(`channelSales.${key}.city`, 'ALL')
  const scope = useMemo((): Scope | null => {
    const c = city === 'ALL' ? undefined : city
    if (!withDates) return { channel, city: c }
    if (preset === 'custom') return { channel, from: from || undefined, to: to || undefined, city: c }
    const days = Number(preset)
    if (!days) return { channel, city: c }                     // all time
    if (!coverage) return null
    const r = presetRange(days, coverage)
    return r ? { channel, from: r.from, to: r.to, city: c } : null
  }, [channel, preset, from, to, city, coverage, withDates])
  return { preset, setPreset, from, setFrom, to, setTo, city, setCity, withDates, scope }
}

// A labelled rule between sections. Each section's filters sit BELOW its rule, so a picker can never
// read as governing the whole page (2026-10-27).
function SectionDivider({ label, icon, first = false }: { label: string; icon?: React.ReactNode; first?: boolean }) {
  return (
    <div className={`${first ? 'mb-4 mt-1' : 'mb-4 mt-8'} flex items-center gap-3`} role="separator" aria-label={label}>
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-line to-line" />
      <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-[11px] font-bold uppercase tracking-wide text-ink-faint">
        {icon}{label}
      </span>
      <div className="h-px flex-1 bg-gradient-to-l from-transparent via-line to-line" />
    </div>
  )
}

// The section's own date + city picker. Sits in the section header.
function ScopeBar({ s, cities }: { s: SectionScope; cities: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-soft">
      {cities.length > 1 && (
        <SegmentedControl
          options={[{ value: 'ALL', label: 'All cities' }, ...cities.map(c => ({ value: c, label: c }))]}
          value={s.city} onChange={v => s.setCity(v)}
        />
      )}
      {s.withDates && (
      <select
        value={s.preset} onChange={e => s.setPreset(e.target.value)}
        className="rounded-lg border border-line bg-surface px-2 py-1.5 text-xs text-ink"
      >
        {RANGE_PRESETS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
      </select>
      )}
      {s.withDates && s.preset === 'custom' && (
        <>
          <input
            type="date" value={s.from} max={s.to || undefined} onChange={e => s.setFrom(e.target.value)}
            className="rounded-lg border border-line bg-surface px-2 py-1.5 text-xs text-ink"
          />
          <span>→</span>
          <input
            type="date" value={s.to} min={s.from || undefined} onChange={e => s.setTo(e.target.value)}
            className="rounded-lg border border-line bg-surface px-2 py-1.5 text-xs text-ink"
          />
        </>
      )}
    </div>
  )
}

// "29 Jul – 25 Oct · 89 days · all cities" — what a section's numbers actually cover.
const scopeText = (a: Analytics | null, city: string) =>
  a?.window
    ? `${fmtDay(a.window.from)} – ${fmtDay(a.window.to)} · ${a.window.days} day${a.window.days === 1 ? '' : 's'} · ${city === 'ALL' ? 'all cities' : city}`
    : ''

// What a section shows while its numbers load, fail, or come back empty for its scope.
function SectionState({ r }: { r: { data: Analytics | null; failed: boolean } }) {
  if (r.failed) return <p className="px-4 py-6 text-sm text-bad">Could not load these numbers.</p>
  if (!r.data) return <p className="px-4 py-6 text-sm text-ink-soft">Loading…</p>
  return <p className="px-4 py-6 text-sm text-ink-soft">No sales in this range — widen the dates or pick another city.</p>
}

const changePct = (now: number, before: number) => (before > 0 ? ((now - before) / before) * 100 : null)

// "19 – 25 Oct" for a column header's date line.
const recentSpan = (w?: { from: string; to: string }) => (w ? `${fmtDay(w.from)} – ${fmtDay(w.to)}` : undefined)
// A row's share of the scope's last 30 days, on the table's measure.
const share30 = (m: Measure, own: RecentTotals, all: RecentTotals) => {
  const den = m === 'gmv' ? all.gmv30 : all.units30
  return den ? (m === 'gmv' ? own.gmv30 : own.units30) / den : 0
}
// One recent-total cell, in the table's measure.
// Names the week, because it is not always the newest: one with under 4 days is passed over.
const wowSub = (a: Analytics | null) => (a?.wowWeek ? `${recentSpan(a.wowWeek)} vs week before` : 'latest wk vs previous')

function RecentCell({ units, gmv, measure }: { units: number; gmv: number; measure: Measure }) {
  return (
    <td className="px-3 py-2 text-right tabular-nums text-ink">
      {measure === 'gmv' ? rupees(gmv) : u(units)}
    </td>
  )
}

// "Jun" — the month the data starts, for the "Change since" column label.
const trendSince = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' })

// Compact bar labels for the small category charts: "₹1.2L", "₹45k", "1.2k", "850".
const compact = (m: Measure, v: number) => {
  if (m === 'gmv') return v >= 1e5 ? `₹${(v / 1e5).toFixed(1)}L` : v >= 1000 ? `₹${Math.round(v / 1000)}k` : `₹${Math.round(v)}`
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))
}
// Above this many bars a total on every bar collides in a small chart; the tooltip still has it.
const MAX_LABELLED_BARS = 10

// Growth by category: one small bar chart per category, each on ITS OWN scale, so a 2%-of-sales
// category's rise or fall is as visible as wheat flour's. Same bars as the main chart — period totals,
// hollow when partial, rates and change in the tooltip. Heights compare WITHIN a chart, never across.
function CategoryTrends({ channel, coverage, version, cities }: { channel: Channel; coverage: Coverage | null; version: number; cities: string[] }) {
  const chart = useChartTheme()
  const sc = useSectionScope(channel, 'categoryTrends', coverage, 'all', false)
  const r = useAnalytics(sc.scope, version)
  const d = r.data?.window ? r.data : null
  const [measure, setMeasure] = useStickyState('channelSales.categoryTrends.measure', 'gmv')
  const m = (measure === 'units' ? 'units' : 'gmv') as Measure
  const [grain, setGrain] = useStickyState('channelSales.categoryTrends.grain', 'week')
  const g = (grain === 'month' ? 'month' : 'week') as 'week' | 'month'
  const cats = d?.categories ?? []
  return (
    <Card className="mb-4 px-4 py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-bold text-ink">Category trends — total {MEASURE_INLINE[m]} per {g}</h2>
          <p className="text-xs text-ink-faint">{scopeText(d, sc.city)} · all time · each chart has its own scale</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ScopeBar s={sc} cities={cities} />
          <MeasureToggle value={m} onChange={setMeasure} />
          <SegmentedControl
            options={[{ value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }]}
            value={g} onChange={v => setGrain(v)}
          />
        </div>
      </div>
      {!d ? <SectionState r={r} /> : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {cats.map(c => {
            const pts = (g === 'week' ? c.periods.weekly : c.periods.monthly).map(p => ({
              label: p.label,
              value: measureValue(m, p.units, p.gmv),
              changePct: m === 'gmv' ? p.gmvChangePct : p.changePct,
              complete: p.complete,
              days: p.days,
              unitsPerDay: p.perDay,
              gmvPerDay: p.gmvPerDay,
            }))
            const trend = m === 'gmv' ? c.gmvSinceStartPct : c.sinceStartPct
            return (
              <div key={c.category} className="min-w-0 rounded-xl border border-line px-3 py-2.5">
                <div className="mb-1 flex items-baseline justify-between gap-2">
                  <p className="min-w-0 truncate text-xs font-bold text-ink">{c.category}</p>
                  <p className="shrink-0 text-[11px] text-ink-soft">
                    {m === 'gmv' ? money(c.gmv) : `${u(c.units)} units`}
                    {trend !== null && (
                      <span className={`ml-1.5 font-bold ${growthTone(trend)}`} title={d.edgeWindows ? `Last 4 weeks (${span(d.edgeWindows.last)}) vs first 4 weeks (${span(d.edgeWindows.first)})` : 'Under 8 weeks of sales'}>
                        {signed(trend)}
                      </span>
                    )}
                  </p>
                </div>
                <div className="h-36 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={pts} margin={{ top: 16, right: 2, left: 2, bottom: 0 }}>
                      <XAxis dataKey="label" hide />
                      <YAxis hide domain={[0, 'auto']} />
                      <Tooltip cursor={{ fill: chart.grid }} content={<PeriodTooltip measure={m} />} />
                      <Bar dataKey="value" radius={[3, 3, 0, 0]} maxBarSize={36}>
                        {pts.map((p, i) => (
                          <Cell key={i}
                            fill={p.complete ? chart.series[0] : 'transparent'}
                            stroke={chart.series[0]} strokeWidth={p.complete ? 0 : 1.5} />
                        ))}
                        {pts.length <= MAX_LABELLED_BARS && (
                          <LabelList dataKey="value" position="top" fontSize={9} fill={chart.ink}
                            formatter={(v: unknown) => compact(m, Number(v))} />
                        )}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                {pts.length > 0 && (
                  <p className="mt-1 flex justify-between text-[10px] text-ink-faint">
                    <span>{pts[0].label}</span><span>{pts[pts.length - 1].label}</span>
                  </p>
                )}
              </div>
            )
          })}
        </div>
      )}
      <p className="mt-2 text-xs text-ink-faint">
        Bars are each {g}'s total; hover for daily rates and the change. The % beside each total is the
        change since {d?.window ? trendSince(d.window.from) : 'the start'}: the last 4 weeks against the first 4. Hollow bars are partial {g}s.
        {g === 'week' && ' Totals print on the bars up to 10 weeks — over that, hover.'}
      </p>
    </Card>
  )
}

const INFERRED_FIELD_TEXT: Record<string, string> = {
  saleDate: 'sale date', channelSku: 'listing id', productName: 'product name',
  city: 'city', units: 'units sold', gmv: 'GMV',
}

// The switch remounts everything below it, so no state, open drawer or in-flight request from one
// channel can land on the other.
export default function ChannelSalesPage() {
  const [stored, setChannel] = useStickyState('channelSales.channel', 'firstclub')
  const channel: Channel = stored === 'blinkit' ? 'blinkit' : 'firstclub'
  return <ChannelView key={channel} channel={channel} onChannel={setChannel} />
}

function ChannelView({ channel, onChannel }: { channel: Channel; onChannel: (c: Channel) => void }) {
  const info = CHANNELS[channel]
  const chart = useChartTheme()
  const [coverage, setCoverage] = useState<Coverage | null>(null)
  const [covErr, setCovErr] = useState(false)
  // Bumped by an upload so every section refetches.
  const [version, setVersion] = useState(0)
  const loadCoverage = useCallback(async () => {
    try { setCoverage(await fetchCoverage(channel)); setCovErr(false) } catch { setCovErr(true) }
  }, [channel])
  useEffect(() => { void loadCoverage() }, [loadCoverage])
  const allCities = coverage?.cities ?? []

  const chartScope = useSectionScope(channel, 'chart', coverage, 'all', false)
  const insightScope = useSectionScope(channel, 'insights', coverage, '30')
  const productScope = useSectionScope(channel, 'products', coverage, 'all', false)
  const categoryScope = useSectionScope(channel, 'categories', coverage, 'all', false)
  const chartR = useAnalytics(chartScope.scope, version)
  const productR = useAnalytics(productScope.scope, version)
  const categoryR = useAnalytics(categoryScope.scope, version)
  const dChart = chartR.data?.window ? chartR.data : null
  const dp = productR.data?.window ? productR.data : null
  const dc = categoryR.data?.window ? categoryR.data : null

  // Tiles: their own range + city (default last 7 days), each figure against the period of the SAME
  // length just before it. "All time" has no before, so its change lines say so instead of a %.
  const tileScope = useSectionScope(channel, 'tiles', coverage, '7')
  const tileDays = useMemo(() => {
    const sc = tileScope.scope
    if (!sc?.from || !sc.to) return null
    return Math.round((new Date(`${sc.to}T12:00:00Z`).getTime() - new Date(`${sc.from}T12:00:00Z`).getTime()) / 86400000) + 1
  }, [tileScope.scope])
  const tileBeforeScope = useMemo((): Scope | null => {
    const sc = tileScope.scope
    if (!sc?.from || !tileDays) return null
    const start = new Date(`${sc.from}T12:00:00Z`).getTime()
    return { channel, from: iso(new Date(start - tileDays * 86400000)), to: iso(new Date(start - 86400000)), city: sc.city }
  }, [channel, tileScope.scope, tileDays])
  const tileR = useAnalytics(tileScope.scope, version)
  const tileNow = tileR.data?.window ? tileR.data : null
  const tileBefore = useAnalytics(tileBeforeScope, version).data

  // Units/GMV is chosen PER SECTION, beside the thing it changes — a single toggle at the top of the
  // page read as if it governed the whole page, which it never did (2026-10-27). The chart keeps the
  // old storage key so a saved choice carries over.
  const [measure, setMeasure] = useStickyState('channelSales.measure', 'units')
  const m = (measure === 'gmv' ? 'gmv' : 'units') as Measure
  const [measureP, setMeasureP] = useStickyState('channelSales.measure.products', 'units')
  const mp = (measureP === 'gmv' ? 'gmv' : 'units') as Measure
  const [measureC, setMeasureC] = useStickyState('channelSales.measure.categories', 'units')
  const mc = (measureC === 'gmv' ? 'gmv' : 'units') as Measure
  const [grain, setGrain] = useStickyState('channelSales.grain', 'day')
  const g = (['day', 'week', 'month'].includes(grain) ? grain : 'day') as Grain
  // Columns that no longer exist (the lifetime value/share, per-active-day) fold onto the last-30-days
  // column, which is now the table's default order.
  const RETIRED_SORTS = ['value', 'share', 'units', 'gmv', 'unitsShare', 'gmvShare', 'perActiveDay']
  const [sortRaw, setSort] = useStickyState('channelSales.sort', 'recent30')
  const sort = RETIRED_SORTS.includes(sortRaw) ? 'recent30' : sortRaw
  const [sortDir, setSortDir] = useStickyState('channelSales.sortDir', 'desc')
  const dir = (sortDir === 'asc' ? 'asc' : 'desc') as SortDir
  // Clicking the active column flips direction; a new column starts at its natural end — biggest
  // first for numbers, A→Z for the product name.
  const onSort = (id: string) => {
    if (id === sort) setSortDir(dir === 'asc' ? 'desc' : 'asc')
    else { setSort(id); setSortDir(id === 'product' ? 'asc' : 'desc') }
  }

  const [uploading, setUploading] = useState(false)
  const [uploadResult, setUploadResult] = useState<UploadResult | null>(null)
  const [uploadErr, setUploadErr] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const [insights, setInsights] = useState<Insights | null>(null)
  const [insightBusy, setInsightBusy] = useState(false)
  const autoGen = useRef(false)

  const [pdfBusy, setPdfBusy] = useState(false)
  const [pdfErr, setPdfErr] = useState(false)
  const [openProduct, setOpenProduct] = useState<string | null>(null)
  const [productRows, setProductRows] = useState<SaleRow[] | null>(null)

  // Read the cached note whenever the filters change. This never calls the model, so switching
  // filters is free; generation is a separate, explicit step.
  useEffect(() => {
    let cancelled = false
    setInsights(null)
    if (!insightScope.scope) return
    fetchInsights(insightScope.scope).then(r => { if (!cancelled) setInsights(r) }).catch(() => {})
    return () => { cancelled = true }
  }, [insightScope.scope, version])

  const runInsights = useCallback(async () => {
    setInsightBusy(true)
    if (!insightScope.scope) return
    try { setInsights(await makeInsights(insightScope.scope)) } catch { /* leave the previous note in place */ }
    finally { setInsightBusy(false) }
  }, [insightScope.scope])

  // Generate once, unprompted, on the first visit that has data but no note — so the section is
  // useful on arrival instead of showing an empty box with a button. Only once per page load, and
  // never for a filter change (that would fire a model call per click).
  useEffect(() => {
    if (autoGen.current || !insights || insights.empty || insights.text || insightBusy) return
    autoGen.current = true
    void runInsights()
  }, [insights, insightBusy, runInsights])

  const onFile = async (file: File) => {
    setUploading(true); setUploadErr(null); setUploadResult(null)
    try {
      const text = await file.text()
      setUploadResult(await uploadCsv(text, file.name))
      await loadCoverage()
      setVersion(v => v + 1)
    } catch (e: any) {
      // The API names a bad header explicitly (wrong file / changed export); anything else is opaque.
      const msg = String(e?.message ?? '')
      setUploadErr(msg.includes('missing_columns')
        ? 'That file does not have the expected columns — is it the MTD report?'
        : 'Upload failed.')
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  // The PDF is rendered server-side from the same analytics call the page made, so the print and the
  // screen cannot disagree. It carries whatever AI note is already cached for this scope — generating
  // one here would hang a download click on an LLM call.
  const onPdf = async () => {
    setPdfBusy(true)
    if (!insightScope.scope) return
    try { await downloadPdf(insightScope.scope) } catch { setPdfErr(true) } finally { setPdfBusy(false) }
  }

  const openRows = async (productName: string) => {
    setOpenProduct(productName); setProductRows(null)
    try {
      const r = await fetchProductRows(productName, productScope.scope ?? { channel })
      setProductRows(r.rows)
    } catch { setProductRows([]) }
  }

  const cities = useMemo(() => dChart?.cities.map(c => c.city) ?? [], [dChart])
  const productCities = useMemo(() => dp?.recentTotals.cities30.map(c => c.city) ?? [], [dp])

  // One bar per calendar day, segmented by city. No dual axis — the Units/GMV toggle switches the
  // single scale rather than stacking two of them on one plot.
  const dailyData = useMemo(() => {
    if (!dChart) return []
    return dChart.daily.map(d => {
      const row: Record<string, any> = { date: d.date }
      for (const c of cities) row[c] = measureValue(m, d.byCity[c]?.units ?? 0, d.byCity[c]?.gmv ?? 0)
      return row
    })
  }, [dChart, m, cities])

  // The API ranks products by units; the table re-ranks by whichever column is active AND by the
  // measure on screen — otherwise the GMV view shows GMV numbers in units order.
  // Week/month bars. One series (periods carry no city split), so no legend — the title names it.
  const periodData = useMemo(() => {
    if (!dChart || g === 'day') return []
    const pts = g === 'week' ? dChart.periods.weekly : dChart.periods.monthly
    return pts.map(p => ({
      label: p.label,
      value: measureValue(m, p.units, p.gmv),
      changePct: m === 'gmv' ? p.gmvChangePct : p.changePct,
      complete: p.complete,
      days: p.days,
      unitsPerDay: p.perDay,
      gmvPerDay: p.gmvPerDay,
    }))
  }, [dChart, g, m])

  const products = useMemo(() => {
    const rows = [...(dp?.products ?? [])]
    const sign = dir === 'asc' ? 1 : -1
    return rows.sort((a, b) => {
      const av = sortValue(a, sort, mp), bv = sortValue(b, sort, mp)
      // A null WoW/MoM means "no comparable prior period", not a value — it sinks to the bottom in
      // BOTH directions rather than sorting as if it were zero.
      if (av === null && bv === null) return 0
      if (av === null) return 1
      if (bv === null) return -1
      if (typeof av === 'string' || typeof bv === 'string') return sign * String(av).localeCompare(String(bv))
      return sign * (av - bv)
    })
  }, [dp, sort, dir, mp])

  // Scale for the share bars: the largest value in the table, NOT the first row — the first row is
  // only the maximum while the table happens to be sorted by that column.
  // The API ranks categories by units. The table has no sort headers, so in the GMV view that left
  // the biggest number in the middle of the list — re-rank on whichever measure is showing.
  const categories = useMemo(
    () => [...(dc?.categories ?? [])]
      .sort((a, b) => measureValue(mc, b.recent.units30, b.recent.gmv30) - measureValue(mc, a.recent.units30, a.recent.gmv30)),
    [dc, mc])

  const maxProduct = useMemo(
    () => (dp?.products ?? []).reduce((mx, p) => Math.max(mx, measureValue(mp, p.recent.units30, p.recent.gmv30)), 0),
    [dp, mp])

  const exportCsv = () => {
    if (!dp) return
    downloadCsv(`channel-sales-${channel}-${csvStamp()}.csv`, toCsv(dp.products, [
      { header: 'Product', value: r => r.productName },
      { header: 'Listing IDs', value: r => r.channelSkus.join(' | ') },
      { header: 'Units share of last 30 days', value: r => (dp.recentTotals.units30 ? r.recent.units30 / dp.recentTotals.units30 : 0) },
      { header: 'GMV share of last 30 days', value: r => (dp.recentTotals.gmv30 ? r.recent.gmv30 / dp.recentTotals.gmv30 : 0) },
      { header: 'Avg price last 30 days', value: r => (r.recent.units30 ? Math.round(r.recent.gmv30 / r.recent.units30) : '') },
      { header: 'Units last 7 days', value: r => r.recent.units7 },
      { header: 'GMV last 7 days', value: r => r.recent.gmv7 },
      { header: 'Units last 30 days', value: r => r.recent.units30 },
      { header: 'GMV last 30 days', value: r => r.recent.gmv30 },
      { header: 'WoW % (units/day)', value: r => (r.wowPct ?? '') },
      { header: 'WoW % (GMV/day)', value: r => (r.gmvWowPct ?? '') },
      { header: 'WoW status', value: r => r.wowStatus },
      { header: 'MoM % (units/day)', value: r => (r.momPct ?? '') },
      { header: 'MoM % (GMV/day)', value: r => (r.gmvMomPct ?? '') },
      { header: 'MoM status', value: r => r.momStatus },
      { header: 'Change since start % — last 4 wks vs first 4 (units)', value: r => (r.sinceStartPct ?? '') },
      { header: 'Change since start % — last 4 wks vs first 4 (GMV)', value: r => (r.gmvSinceStartPct ?? '') },
      // Lifetime figures stay in the export for anyone reconciling totals — off the screen only.
      { header: 'Units (all time)', value: r => r.units },
      { header: 'GMV (all time)', value: r => r.gmv },
      { header: 'Units share (all time)', value: r => r.unitsShare },
      { header: 'GMV share (all time)', value: r => r.gmvShare },
      { header: 'Active days (all time)', value: r => r.activeDays },
      { header: 'First sale', value: r => r.firstSale },
      { header: 'Last sale', value: r => r.lastSale },
      ...(productCities.map(c => ({ header: `${c} units last 30 days`, value: (r: ProductStat) => r.recent.cities30.find(x => x.city === c)?.units ?? 0 }))),
    ]))
  }

  const hasData = !!coverage?.rows
  // One tile per category that sold in either week, biggest GMV first; change is on GMV.
  const categoryTiles = useMemo(() => {
    if (!tileNow) return []
    const before = new Map((tileBefore?.categories ?? []).map(c => [c.category, c.gmv]))
    const names = new Set([...tileNow.categories.map(c => c.category), ...before.keys()])
    return [...names].map(category => {
      const now = tileNow.categories.find(c => c.category === category)
      const gmv = now?.gmv ?? 0
      return { category, gmv, units: now?.units ?? 0, change: tileBefore ? changePct(gmv, before.get(category) ?? 0) : undefined }
    }).sort((a, b) => b.gmv - a.gmv)
  }, [tileNow, tileBefore])
  // Top-5 share by GMV ranks on GMV — the top five by GMV are not the top five by units.
  const top5GmvShare = useMemo(() => {
    if (!tileNow?.summary.gmv) return 0
    const top = [...tileNow.products].sort((a, b) => b.gmv - a.gmv).slice(0, 5).reduce((t, p) => t + p.gmv, 0)
    return top / tileNow.summary.gmv
  }, [tileNow])

  return (
    <div className="mx-auto max-w-6xl p-4 pb-24">
      <header className="mb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-ink">Channel Sales</h1>
            <p className="mt-0.5 text-sm text-ink-soft">
              What {info.name} actually sold, {info.source}.{' '}
              <span className="text-ink-faint">{info.gmvNote}</span>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <SegmentedControl
              options={(Object.keys(CHANNELS) as Channel[]).map(c => ({ value: c, label: CHANNELS[c].name }))}
              value={channel} onChange={onChannel}
            />
            {/* Blinkit's numbers arrive by themselves, and its file has a different shape. */}
            {channel === 'firstclub' && (<>
            <input
              ref={fileRef} type="file" accept=".csv,text/csv" className="hidden"
              onChange={e => { const f = e.target.files?.[0]; if (f) void onFile(f) }}
            />
            <button
              type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
              className="inline-flex items-center gap-1.5 rounded-full bg-ink px-3.5 py-2 text-xs font-bold text-canvas disabled:opacity-60"
            >
              <Upload size={14} />{uploading ? 'Reading…' : 'Upload report'}
            </button>
            </>)}
          </div>
        </div>

        {coverage?.from && (
          <p className="mt-2 text-xs text-ink-faint">
            Holding {u(coverage.rows)} rows over {coverage.days} day{coverage.days === 1 ? '' : 's'},{' '}
            {fmtDay(coverage.from)} – {fmtDay(coverage.to!)} · {coverage.cities.join(', ')}
          </p>
        )}
      </header>

      {uploadResult && (
        <Card className="mb-4 border-good/40 px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="text-sm text-ink">
              <p className="font-medium">
                Added {u(uploadResult.inserted)} new row{uploadResult.inserted === 1 ? '' : 's'}
                {uploadResult.unchanged > 0 && <> · {u(uploadResult.unchanged)} already had</>}
                {uploadResult.updated > 0 && <> · {u(uploadResult.updated)} restated</>}
              </p>
              {uploadResult.unchanged > 0 && uploadResult.inserted === 0 && (
                <p className="mt-0.5 text-xs text-ink-soft">
                  Every row was already recorded — re-sending a report is safe and changes nothing.
                </p>
              )}
              {uploadResult.rejectedCount > 0 && (
                <p className="mt-0.5 text-xs text-warn">
                  {uploadResult.rejectedCount} line{uploadResult.rejectedCount === 1 ? '' : 's'} skipped
                  {' '}(e.g. line {uploadResult.rejected[0]?.line}: {uploadResult.rejected[0]?.reason})
                </p>
              )}
              {(uploadResult.inferred?.length ?? 0) > 0 && (
                <p className="mt-0.5 text-xs text-warn">
                  The report's column names changed — read by content:{' '}
                  {uploadResult.inferred!.map(c => `"${c.header}" as ${INFERRED_FIELD_TEXT[c.field] ?? c.field}`).join(', ')}.
                  {' '}Check the numbers look right.
                </p>
              )}
              {uploadResult.restatements.length > 0 && (
                <p className="mt-0.5 text-xs text-warn">
                  FirstClub changed numbers it had already reported — the newest file wins.
                </p>
              )}
            </div>
            <button type="button" onClick={() => setUploadResult(null)} className="text-ink-faint hover:text-ink">
              <X size={16} />
            </button>
          </div>
        </Card>
      )}
      {uploadErr && <Card className="mb-4 border-bad/40 px-4 py-3 text-sm text-bad">{uploadErr}</Card>}

      {!coverage && !covErr && <p className="text-sm text-ink-soft">Loading…</p>}
      {covErr && <Card className="px-4 py-3 text-sm text-bad">Could not load channel sales.</Card>}

      {coverage && !hasData && (
        <Card className="px-5 py-8 text-center">
          <p className="text-sm font-medium text-ink">No channel sales yet</p>
          <p className="mx-auto mt-2 max-w-md text-sm text-ink-soft">
            {channel === 'blinkit' ? 'Blinkit sales load each morning once the daily Blinkit pull is switched on.' : (<>
            Upload a FirstClub MTD report with the button above, or forward the emails to{' '}
            <code className="rounded bg-surface-alt px-1.5 py-0.5 text-xs text-ink">sales-millstory@nexaawiot.resend.app</code>{' '}
            once inbound sales is switched on. Reports overlap by design — forwarding the same month
            twice will not double-count anything.
            </>)}
          </p>
        </Card>
      )}

      {coverage && hasData && (
        <>
          <SectionDivider label="Snapshot" first />
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-ink-faint">
              {scopeText(tileNow, tileScope.city)}
              {tileBeforeScope && <> · change vs {fmtDay(tileBeforeScope.from!)} – {fmtDay(tileBeforeScope.to!)}</>}
            </p>
            <ScopeBar s={tileScope} cities={allCities} />
          </div>
          {!tileNow && <Card className="mb-4"><SectionState r={tileR} /></Card>}
          {tileNow && (<>
          <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-3">
            <Tile label="Units sold" value={u(tileNow.summary.units)}
              sub={<ChangeLine days={tileDays} pct={tileBefore ? changePct(tileNow.summary.units, tileBefore.summary.units) : undefined} />} />
            <Tile label={info.gmvTile} value={money(tileNow.summary.gmv)}
              sub={<ChangeLine days={tileDays} pct={tileBefore ? changePct(tileNow.summary.gmv, tileBefore.summary.gmv) : undefined} />} />
            <Tile label="Top 5 share · GMV" value={pct1(top5GmvShare)}
              sub={`${pct1(tileNow.summary.top5UnitsShare)} of units`} />
          </div>
          {categoryTiles.length > 0 && (
            <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {categoryTiles.map(c => (
                <Tile key={c.category} label={c.category} value={money(c.gmv)}
                  sub={<><ChangeLine days={tileDays} pct={c.change} /><br />{u(c.units)} units</>} />
              ))}
            </div>
          )}
          </>)}

          <SectionDivider label="Categories" />
          <Card className="mb-4 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <div>
                <h2 className="text-sm font-bold text-ink">Categories</h2>
                <p className="text-xs text-ink-faint">
                  {scopeText(dc, categoryScope.city)}{dc && <> · {dc.categories.length} groups, by listing name</>} · ordered and shared on the last 30 days
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <ScopeBar s={categoryScope} cities={allCities} />
                <MeasureToggle value={mc} onChange={setMeasureC} />
              </div>
            </div>
            {!dc ? <SectionState r={categoryR} /> : (<>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-y border-line bg-surface-alt text-[11px] uppercase tracking-wide text-ink-faint">
                  <tr>
                    <th className="px-4 py-2 text-left font-bold">Category</th>
                    {/* Follows this table's own Units/GMV toggle. */}
                    <th className="px-3 py-2 text-right font-bold">
                      Last 7 days
                      {dc?.recentWindows && <span className="block text-[10px] font-normal normal-case tracking-normal text-ink-faint">{recentSpan(dc.recentWindows.d7)}</span>}
                    </th>
                    <th className="px-3 py-2 text-right font-bold">
                      Last 30 days
                      {dc?.recentWindows && <span className="block text-[10px] font-normal normal-case tracking-normal text-ink-faint">{recentSpan(dc.recentWindows.d30)}</span>}
                    </th>
                    <th className="px-3 py-2 text-right font-bold">
                      Share
                      <span className="block text-[10px] font-normal normal-case tracking-normal text-ink-faint">of last 30 days</span>
                    </th>
                    <th className="px-3 py-2 text-right font-bold">
                      Avg price
                      <span className="block text-[10px] font-normal normal-case tracking-normal text-ink-faint">last 30 days</span>
                    </th>
                    <th className="px-3 py-2 text-right font-bold">
                      {MEASURES[mc]}/day WoW
                      <span className="block text-[10px] font-normal normal-case tracking-normal text-ink-faint">{wowSub(dc)}</span>
                    </th>
                    <th className="px-3 py-2 text-right font-bold">
                      {MEASURES[mc]}/day MoM
                      <span className="block text-[10px] font-normal normal-case tracking-normal text-ink-faint">this month vs last</span>
                    </th>
                    <th className="px-3 py-2 text-right font-bold"
                      title={dc?.edgeWindows ? `Last 4 weeks (${span(dc.edgeWindows.last)}) vs first 4 weeks (${span(dc.edgeWindows.first)})` : 'Last 4 weeks vs first 4 weeks'}>
                      {dc?.window ? `Change since ${trendSince(dc.window.from)}` : 'Change since start'}
                    </th>
                    <th className="px-3 py-2 text-left font-bold">Weekly</th>
                  </tr>
                </thead>
                <tbody>
                  {categories.map(c => (
                    <tr key={c.category} className="border-b border-line-soft last:border-0">
                      <td className="px-4 py-2">
                        <span className="text-ink">{c.category}</span>
                        <span className="ml-1.5 text-xs text-ink-faint">{c.products}</span>
                      </td>
                      <RecentCell units={c.recent.units7} gmv={c.recent.gmv7} measure={mc} />
                      <RecentCell units={c.recent.units30} gmv={c.recent.gmv30} measure={mc} />
                      <td className="px-3 py-2 text-right tabular-nums text-ink-soft">
                        {pct1(share30(mc, c.recent, dc.recentTotals))}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-ink-soft">
                        {c.recent.units30 ? rupees(c.recent.gmv30 / c.recent.units30) : '—'}
                      </td>
                      <GrowthCell pct={mc === 'gmv' ? c.gmvWowPct : c.wowPct} status={c.wowStatus}
                        lastSale="" period="week" measure={mc} />
                      <GrowthCell pct={mc === 'gmv' ? c.gmvMomPct : c.momPct} status={c.momStatus}
                        lastSale="" period="month" measure={mc} />
                      <SinceStartCell pct={mc === 'gmv' ? c.gmvSinceStartPct : c.sinceStartPct} edge={c.edgeTotals} windows={dc.edgeWindows} measure={mc} />
                      <Sparkline values={mc === 'gmv' ? c.weeklyGmvPerDay : c.weeklyPerDay} labels={dc.weekLabels} />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="px-4 py-2 text-[11px] text-ink-faint">
              Categories are keyword rules on the channel's listing name. An unmatched listing reports as "Other" rather than being forced into a group.
            </p>
            </>)}
          </Card>


          <SectionDivider label="Category trends" />
          <CategoryTrends channel={channel} coverage={coverage} version={version} cities={allCities} />

          <SectionDivider label="Sales over time" />
          <Card className="mb-4 px-4 py-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-ink">
                  {g === 'day' ? `Daily ${MEASURE_INLINE[m]}` : `Total ${MEASURE_INLINE[m]} sold per ${g}`}
                </h2>
                <p className="text-xs text-ink-faint">{scopeText(dChart, chartScope.city)}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <ScopeBar s={chartScope} cities={allCities} />
                <MeasureToggle value={m} onChange={setMeasure} />
                <SegmentedControl
                  options={(['day', 'week', 'month'] as Grain[]).map(k => ({ value: k, label: GRAINS[k] }))}
                  value={g} onChange={v => setGrain(v)}
                />
              </div>
            </div>
            {!dChart ? <SectionState r={chartR} /> : (<>
            <div className="h-64 w-full">
             {g !== 'day' ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={periodData} margin={{ top: 18, right: 8, left: 4, bottom: 4 }}>
                  <CartesianGrid stroke={chart.grid} vertical={false} />
                  <XAxis dataKey="label" tick={{ fill: chart.axis, fontSize: 11 }}
                    axisLine={{ stroke: chart.grid }} tickLine={false} interval={0} />
                  <YAxis tick={{ fill: chart.axis, fontSize: 11 }} axisLine={false} tickLine={false}
                    tickFormatter={(v: number) => (m === 'gmv' ? axisRupees(v) : u(v))}
                    width={m === 'gmv' ? 52 : 40} />
                  <Tooltip cursor={{ fill: chart.grid }} content={<PeriodTooltip measure={m} />} />
                  <Bar dataKey="value" name={GRAINS[g]} radius={[4, 4, 0, 0]} maxBarSize={64}>
                    {/* A clipped period is drawn hollow, and its tooltip says "partial" — the total
                        is real but not comparable to a whole period's. */}
                    {periodData.map((d, i) => (
                      <Cell key={i}
                        fill={d.complete ? chart.series[0] : 'transparent'}
                        stroke={chart.series[0]} strokeWidth={d.complete ? 0 : 2} />
                    ))}
                    {/* The period total is the headline; rates and change live in the tooltip. */}
                    <LabelList dataKey="value" position="top" fontSize={11}
                      formatter={(v: any) => (m === 'gmv' ? money(Number(v)) : u(Number(v)))}
                      fill={chart.ink} />
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
             ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={dailyData} margin={{ top: 4, right: 8, left: 4, bottom: 4 }}>
                  <CartesianGrid stroke={chart.grid} vertical={false} />
                  <XAxis
                    dataKey="date" tickFormatter={fmtDay} tick={{ fill: chart.axis, fontSize: 11 }}
                    axisLine={{ stroke: chart.grid }} tickLine={false} minTickGap={16}
                  />
                  <YAxis
                    tick={{ fill: chart.axis, fontSize: 11 }} axisLine={false} tickLine={false}
                    tickFormatter={(v: number) => (m === 'gmv' ? axisRupees(v) : u(v))} width={m === 'gmv' ? 52 : 40}
                  />
                  <Tooltip cursor={{ fill: chart.grid }} content={<DayTooltip measure={m} cities={cities} />} />
                  {cities.length > 1 && (
                    <Legend verticalAlign="top" align="right" height={24} iconType="square"
                      wrapperStyle={{ fontSize: 11, color: chart.ink }} />
                  )}
                  {cities.map((c, i) => (
                    <Bar
                      key={c} dataKey={c} name={c} stackId="city"
                      fill={chart.series[i % chart.series.length]}
                      // 2px surface gap between stacked segments; only the top segment gets the
                      // rounded data-end, so the stack reads as one bar rather than stacked pills.
                      stroke={chart.surface} strokeWidth={2}
                      radius={i === cities.length - 1 ? [4, 4, 0, 0] : undefined}
                      maxBarSize={26}
                    />
                  ))}
                </BarChart>
              </ResponsiveContainer>
             )}
            </div>
            <p className="mt-2 text-xs text-ink-faint">
              {g === 'day'
                ? 'Every calendar day in the window is shown, including days with no sales.'
                : `Each bar shows the ${g}'s total ${MEASURE_INLINE[m]}; hover for daily rates and the change. Change is measured on ${MEASURE_INLINE[m]} per day, so a part-${g} is not read as a fall. Hollow bars are partial periods.`}
            </p>
            </>)}
          </Card>

          <SectionDivider label="Products" />
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <div>
                <h2 className="text-sm font-bold text-ink">Products</h2>
                <p className="text-xs text-ink-faint">
                  {scopeText(dp, productScope.city)}{dp && <> · {products.length} grouped by name</>} · sorted and shared on the last 30 days
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <ScopeBar s={productScope} cities={allCities} />
                <MeasureToggle value={mp} onChange={setMeasureP} />
                {dp && <CsvButton onClick={exportCsv} />}
              </div>
            </div>
            {!dp ? <SectionState r={productR} /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-y border-line bg-surface-alt text-[11px] uppercase tracking-wide text-ink-faint">
                  <tr>
                    <SortHeader id="product" label="Product" align="left" sort={sort} dir={dir} onSort={onSort} />
                    {/* One measure at a time — the table's own Units/GMV toggle switches
                        the whole table, so the value, the share, the per-day rate and every city
                        column all read in the same unit. Avg price stays: it is the bridge between
                        the two views, and it explains any gap between a product's two shares. */}
                    <SortHeader id="recent7" label="Last 7 days" sub={recentSpan(dp?.recentWindows?.d7)} sort={sort} dir={dir} onSort={onSort} />
                    <SortHeader id="recent30" label="Last 30 days" sub={recentSpan(dp?.recentWindows?.d30)} sort={sort} dir={dir} onSort={onSort} />
                    <SortHeader id="share30" label="Share" sub="of last 30 days" sort={sort} dir={dir} onSort={onSort} />
                    {/* Named for the rate they compare — per day, so a part-week/month is fair. */}
                    <SortHeader id="wow" label={`${MEASURES[mp]}/day WoW`} sub={wowSub(dp)} sort={sort} dir={dir} onSort={onSort} />
                    <SortHeader id="mom" label={`${MEASURES[mp]}/day MoM`} sub="this month vs last" sort={sort} dir={dir} onSort={onSort} />
                    <SortHeader id="trend" label={dp?.window ? `Change since ${trendSince(dp.window.from)}` : 'Change since start'} sort={sort} dir={dir} onSort={onSort} />
                    {/* Not sortable: a sparkline has no single value to sort by — the Trend column
                        beside it is that value. */}
                    <th className="px-3 py-2 text-left font-bold">Weekly</th>
                    <SortHeader id="avgPrice" label="Avg price" sub="last 30 days" sort={sort} dir={dir} onSort={onSort} />
                    {productCities.map(c => (
                      <SortHeader key={c} id={`city:${c}`} label={c} sub="last 30 days" sort={sort} dir={dir} onSort={onSort} />
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {products.map(p => {
                    return (
                      <tr
                        key={p.productName}
                        onClick={() => void openRows(p.productName)}
                        className="cursor-pointer border-b border-line-soft last:border-0 hover:bg-surface-alt"
                      >
                        <td className="px-4 py-2">
                          <span className="text-ink">{shortName(p.productName)}</span>
                          {p.channelSkus.length > 1 && (
                            <span
                              className="ml-1.5 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-bold text-accent"
                              title={`${info.name} listed this product under ${p.channelSkus.length} IDs: ${p.channelSkus.join(', ')}`}
                            >
                              relisted ×{p.channelSkus.length}
                            </span>
                          )}
                        </td>
                        <RecentCell units={p.recent.units7} gmv={p.recent.gmv7} measure={mp} />
                        <RecentCell units={p.recent.units30} gmv={p.recent.gmv30} measure={mp} />
                        <td className="px-3 py-2 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <span className="tabular-nums text-ink-soft">
                              {pct1(share30(mp, p.recent, dp.recentTotals))}
                            </span>
                            {/* The bar scales on the measure on screen, so it always agrees with the
                                percentage beside it. */}
                            <span className="h-1.5 w-12 overflow-hidden rounded-full bg-line">
                              <span
                                className="block h-full rounded-full"
                                style={{ width: `${maxProduct ? (measureValue(mp, p.recent.units30, p.recent.gmv30) / maxProduct) * 100 : 0}%`, background: chart.series[0] }}
                              />
                            </span>
                          </div>
                        </td>
                        <GrowthCell pct={mp === 'gmv' ? p.gmvWowPct : p.wowPct} status={p.wowStatus}
                          lastSale={p.lastSale} period="week" measure={mp} />
                        <GrowthCell pct={mp === 'gmv' ? p.gmvMomPct : p.momPct} status={p.momStatus}
                          lastSale={p.lastSale} period="month" measure={mp} />
                        <SinceStartCell pct={mp === 'gmv' ? p.gmvSinceStartPct : p.sinceStartPct} edge={p.edgeTotals} windows={dp.edgeWindows} measure={mp} />
                        <Sparkline values={mp === 'gmv' ? p.weeklyGmvPerDay : p.weeklyPerDay} labels={dp.weekLabels} />
                        <td className="px-3 py-2 text-right tabular-nums text-ink-soft">
                          {p.recent.units30 ? rupees(p.recent.gmv30 / p.recent.units30) : '—'}
                        </td>
                        {productCities.map(c => {
                          const cs = p.recent.cities30.find(x => x.city === c)
                          return (
                            <td key={c} className="px-3 py-2 text-right tabular-nums text-ink-soft">
                              {mp === 'gmv' ? rupees(cs?.gmv ?? 0) : u(cs?.units ?? 0)}
                            </td>
                          )
                        })}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            )}
          </Card>

          <SectionDivider label="AI summary" icon={<Sparkles size={12} className="text-accent" />} />
          <InsightCard
            data={insights} busy={insightBusy} onRun={() => void runInsights()}
            scopeBar={<ScopeBar s={insightScope} cities={allCities} />}
            pdf={{ busy: pdfBusy, failed: pdfErr, onClick: () => { setPdfErr(false); void onPdf() } }}
          />

          {openProduct && (
            <div className="fixed inset-0 z-50 flex items-end justify-center bg-ink/40 p-0 sm:items-center sm:p-4" onClick={() => setOpenProduct(null)}>
              <Card
                className="max-h-[80vh] w-full max-w-2xl overflow-hidden rounded-b-none sm:rounded-2xl"
                onClick={e => e.stopPropagation()}
              >
                <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
                  <div>
                    <h3 className="text-sm font-bold text-ink">{shortName(openProduct)}</h3>
                    <p className="text-xs text-ink-faint">
                      Every reported row behind this product
                      {dp?.window && <> · {fmtDay(dp.window.from)} – {fmtDay(dp.window.to)}</>}
                      {productScope.city !== 'ALL' && <> · {productScope.city}</>}
                    </p>
                  </div>
                  <button type="button" onClick={() => setOpenProduct(null)} className="text-ink-faint hover:text-ink">
                    <X size={18} />
                  </button>
                </div>
                <div className="max-h-[60vh] overflow-y-auto">
                  {productRows === null && <p className="px-4 py-6 text-sm text-ink-soft">Loading…</p>}
                  {productRows?.length === 0 && <p className="px-4 py-6 text-sm text-ink-soft">No rows.</p>}
                  {!!productRows?.length && (
                    <table className="w-full text-sm">
                      <thead className="sticky top-0 bg-surface-alt text-[11px] uppercase tracking-wide text-ink-faint">
                        <tr>
                          <th className="px-4 py-2 text-left font-bold">Day</th>
                          <th className="px-3 py-2 text-left font-bold">City</th>
                          <th className="px-3 py-2 text-left font-bold">Listing</th>
                          <th className="px-3 py-2 text-right font-bold">Units</th>
                          <th className="px-3 py-2 text-right font-bold">GMV</th>
                        </tr>
                      </thead>
                      <tbody>
                        {productRows.map((r, i) => (
                          <tr key={i} className="border-b border-line-soft last:border-0">
                            <td className="px-4 py-1.5 text-ink">{fmtDay(r.saleDate.slice(0, 10))}</td>
                            <td className="px-3 py-1.5 text-ink-soft">{r.city}</td>
                            <td className="px-3 py-1.5 font-mono text-[11px] text-ink-faint">{r.channelSku}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-ink">{u(r.units)}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-ink-soft">{rupees(r.gmv)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </Card>
            </div>
          )}
        </>
      )}
    </div>
  )
}
