import { useState, useEffect, Fragment } from 'react'
import { useParams, Link } from 'react-router-dom'
import { Check, FileText } from 'lucide-react'
import { apiGet, apiGetBlob } from '../api/client'
import {
  STAGES, stageById, stageForTask, taskLabel, roleLabel, readingsFrom,
  formatDuration, formatWhen, formatDateTime, formatDate, statusChip, type StageId,
} from './traceLabels'
import { InspectionPhotoGallery } from '../photos/InspectionPhotos'

interface GrainLot {
  lotId: string; kg: number; supplierBatchRef: string | null; vendorName: string | null; receivedAt: string | null
  // Incoming-goods inspection recorded on the physical lot before it was released for use. The PDF's
  // Grain Inspection Record renders the same fields — keep the two in step.
  inspection?: {
    moisture: number | null; foreignMatter: number | null; result: string | null
    inspectedByName: string | null; inspectedAt: string | null
    photos: { url: string; tag: string }[]
  } | null
}
interface WhiteLabelSource { batchCode: string | null; vendorName: string | null; receivedAt: string | null; units: number }
// One possible job a typed code resolves to. A short code (SH-2) can match several jobs, so the
// search box shows these and traces by the chosen jobId — never by the ambiguous short code.
interface Candidate {
  jobId: string; shortId: string | null; batchCode: string | null
  product: string | null; clientName: string | null; poNumber: string | null
  status: string; createdAt: string | null
}
// One line of the cross-job flour genealogy: a counterparty job + how much flour of a variety moved.
interface FlourJobDraw {
  jobId: string; shortId: string | null; batchCode: string | null
  product: string | null; clientName: string | null
  variety: string; kg: number; reason: string
}
interface Trace {
  company: { legalName?: string; gstin?: string }
  job: any
  grain: { variety: string | null; lotTracked: boolean; lots: GrainLot[] }
  whiteLabelSource?: WhiteLabelSource[]
  timeline: any[]
  millRuns: any[]
  subLots: any[]
  materialUsage: any[]
  flags: { system: any[]; stockVariety: any[] }
  dispatch: any | null
  flourDrawnFrom?: FlourJobDraw[]
  flourDrawnBy?: FlourJobDraw[]
  millEnvironment?: MillEnvironment
  incidents?: IncidentContext
  externalLab?: LabCoverage
}

interface LabTestRef {
  id: string; lab: string; certificateNo: string
  testedAt: string; validUntil: string; fileUrl: string; fileName: string
}
interface LabCoverage {
  covering: LabTestRef[]
  lapsed: LabTestRef | null
  daysSinceLapsed: number | null
  contactEmail: string
}

interface ComplianceEntry {
  type: 'maintenance' | 'hygiene' | 'pest'
  performedAt: string
  target: string
  result: 'ok' | 'fail'
  performedByName: string
  externalPerformer: string
  notes: string
  photos: { url: string }[]
  daysBeforeWindow?: number
  gapLabel?: string
}
interface MillEnvironment {
  window: { from: string; to: string } | null
  inWindow: ComplianceEntry[]
  prior: ComplianceEntry[]
}

interface IncidentEntry {
  id: string
  type: 'maintenance' | 'hygiene' | 'pest'
  status: string
  urgency: string
  location: string
  reportedByName: string
  reportedAt: string
  notes: string
  photos: { url: string }[]
  resolvedAt: string | null
  outcomeReason: string
  prior?: boolean
  gapLabel?: string
}
interface IncidentContext {
  window: { from: string; to: string } | null
  during: IncidentEntry[]
  prior: IncidentEntry[]
}

const COMPLIANCE_LABEL: Record<string, string> = {
  maintenance: 'Maintenance', hygiene: 'Hygiene', pest: 'Pest control',
}

// Terminal incident states read as resolved; anything mid-lifecycle (reported/assigned/…) is open.
const INCIDENT_STATUS_CHIP: Record<string, { text: string; cls: string }> = {
  reported: { text: 'Reported', cls: 'bg-amber-100 text-amber-700' },
  assigned: { text: 'Assigned', cls: 'bg-blue-100 text-blue-700' },
  awaiting_review: { text: 'Awaiting review', cls: 'bg-blue-100 text-blue-700' },
  rework: { text: 'Rework', cls: 'bg-amber-100 text-amber-700' },
  approved: { text: 'Resolved', cls: 'bg-green-100 text-green-700' },
  rejected: { text: 'Rejected', cls: 'bg-red-100 text-red-700' },
  dismissed: { text: 'Dismissed', cls: 'bg-gray-200 text-gray-600' },
}
function IncidentRow({ entry }: { entry: IncidentEntry }) {
  const chip = INCIDENT_STATUS_CHIP[entry.status] ?? { text: pretty(entry.status), cls: 'bg-gray-100 text-gray-600' }
  return (
    <div className={`rounded-lg px-2.5 py-2 mb-1.5 last:mb-0 ${
      entry.prior ? 'border border-dashed border-gray-300 bg-gray-50' : 'border border-gray-200 bg-white'
    }`}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${chip.cls}`}>{chip.text}</span>
        {entry.urgency === 'stop_work' && (
          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-red-100 text-red-700">STOP WORK</span>
        )}
        <span className="text-sm font-medium text-gray-800">{COMPLIANCE_LABEL[entry.type] ?? pretty(entry.type)}</span>
        {entry.location && <span className="text-xs text-gray-500">· {entry.location}</span>}
        {entry.prior && (
          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-600">
            Prior · {entry.gapLabel ?? ''} before
          </span>
        )}
      </div>
      <p className="text-[11px] text-gray-500 mt-0.5">
        Reported {formatDateTime(entry.reportedAt)}{entry.reportedByName ? ` · ${entry.reportedByName}` : ''}
        {entry.resolvedAt ? ` · closed ${formatDateTime(entry.resolvedAt)}` : ''}
      </p>
      {entry.notes && <p className="text-[11px] text-gray-600 mt-0.5">{entry.notes}</p>}
      {entry.outcomeReason && <p className="text-[11px] text-gray-500 mt-0.5 italic">{entry.outcomeReason}</p>}
      {!!entry.photos.length && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {entry.photos.map(p => (
            <a key={p.url} href={p.url} target="_blank" rel="noreferrer">
              <img src={p.url} alt="" loading="lazy"
                className="size-22 rounded-lg border border-gray-200 object-cover"
                onError={ev => { (ev.currentTarget as HTMLImageElement).style.display = 'none' }} />
            </a>
          ))}
        </div>
      )}
    </div>
  )
}

const pretty = (s: unknown) => String(s ?? '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())

function ComplianceRow({ entry, prior = false }: { entry: ComplianceEntry; prior?: boolean }) {
  const who = entry.performedByName || entry.externalPerformer
  return (
    <div className={`rounded-lg px-2.5 py-2 mb-1.5 last:mb-0 ${
      prior ? 'border border-dashed border-gray-300 bg-gray-50' : 'border border-gray-200 bg-white'
    }`}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
          entry.result === 'fail' ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'
        }`}>{entry.result === 'fail' ? 'FAIL' : 'PASS'}</span>
        {entry.target && <span className="text-sm font-medium text-gray-800">{entry.target}</span>}
        {prior && (
          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-600">
            Prior · {entry.gapLabel ?? `${entry.daysBeforeWindow}d`} before
          </span>
        )}
      </div>
      <p className="text-[11px] text-gray-500 mt-0.5">
        {formatDateTime(entry.performedAt)}{who ? ` · ${who}` : ''}
      </p>
      {entry.notes && <p className="text-[11px] text-gray-600 mt-0.5">{entry.notes}</p>}
      {!!entry.photos.length && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {entry.photos.map(p => (
            <a key={p.url} href={p.url} target="_blank" rel="noreferrer">
              <img src={p.url} alt="" loading="lazy"
                className="size-22 rounded-lg border border-gray-200 object-cover"
                onError={ev => { (ev.currentTarget as HTMLImageElement).style.display = 'none' }} />
            </a>
          ))}
        </div>
      )}
    </div>
  )
}

function Card({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="bg-white rounded-lg p-4 shadow-sm">
      <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
        {title}{count !== undefined && <span className="text-gray-400 font-normal"> · {count}</span>}
      </h2>
      {children}
    </section>
  )
}

// One labeled line: fixed-width label column so values align down the card.
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2 text-sm">
      <dt className="w-20 shrink-0 text-gray-400">{label}</dt>
      <dd className="text-gray-800 min-w-0">{children ?? '—'}</dd>
    </div>
  )
}

const DRAW_REASON_LABEL: Record<string, string> = {
  fill_consumption: 'packed', blend_intermediate: 'blended',
}

// Cross-job flour genealogy card. Each row is a counterparty job the flour moved to/from, made
// clickable so an auditor can walk the chain (pouch → producing job → its grain lots) hop by hop.
function FlourDrawCard({ title, blurb, draws }: { title: string; blurb: string; draws: FlourJobDraw[] }) {
  if (!draws.length) return null
  return (
    <Card title={title} count={draws.length}>
      <p className="text-[11px] text-gray-500 mb-2">{blurb}</p>
      <div className="space-y-1.5">
        {draws.map((d, i) => {
          // Link by jobId, never shortId: short codes wrap 1..99 and repeat, so a shortId link could
          // resolve to the wrong job. The label stays human-readable (shortId / batch code).
          const label = d.shortId || d.batchCode || 'Job'
          return (
            <div key={i} className="text-sm text-gray-800">
              <span className="font-semibold">
                <Link to={`/trace/${encodeURIComponent(d.jobId)}`} className="text-blue-600 hover:underline">{label}</Link>
              </span>
              <span className="text-gray-500"> · {d.variety} · {d.kg.toLocaleString('en-IN')} kg</span>
              <span className="block text-xs text-gray-500">
                {[d.product, d.clientName, DRAW_REASON_LABEL[d.reason] ?? pretty(d.reason)].filter(Boolean).join(' · ')}
              </span>
            </div>
          )
        })}
      </div>
    </Card>
  )
}

export default function TracePage() {
  const params = useParams()
  const [code, setCode] = useState(params.code ?? '')
  const [trace, setTrace] = useState<Trace | null>(null)
  const [candidates, setCandidates] = useState<Candidate[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [pdfBusy, setPdfBusy] = useState(false)

  // Trace one specific job by its unique id — the only code we ever pass to /trace so a wrapped short
  // code can't resolve to the wrong batch.
  const traceJob = async (jobId: string) => {
    setLoading(true); setErr(null); setTrace(null); setCandidates(null)
    try {
      setTrace(await apiGet<Trace>(`/trace/${encodeURIComponent(jobId)}`))
    } catch {
      setErr("Couldn't load the trace — check the backend connection.")
    } finally { setLoading(false) }
  }

  const search = async (override?: string) => {
    const c = (override ?? code).trim()
    if (!c) return
    setLoading(true); setErr(null); setTrace(null); setCandidates(null)
    try {
      // A 24-hex jobId is already unique — trace straight away (deep-links from the Jobs list use this).
      if (/^[a-f0-9]{24}$/i.test(c)) { setTrace(await apiGet<Trace>(`/trace/${encodeURIComponent(c)}`)); return }
      // Otherwise resolve candidates first: a short code can name several jobs.
      const cands = await apiGet<Candidate[]>(`/trace/candidates/${encodeURIComponent(c)}`)
      if (cands.length === 0) {
        setErr(`No batch found for "${c}". Try the batch code, short ID (e.g. SH-7), or PO number.`)
      } else if (cands.length === 1) {
        setTrace(await apiGet<Trace>(`/trace/${encodeURIComponent(cands[0].jobId)}`))
      } else {
        setCandidates(cands)   // ambiguous — let the user pick the exact batch
      }
    } catch {
      setErr("Couldn't load the trace — check the backend connection.")
    } finally { setLoading(false) }
  }

  // Deep-link: /trace/:code (e.g. from the Jobs list) prefills and runs the search.
  useEffect(() => { if (params.code) { setCode(params.code); search(params.code) } }, [params.code])

  const downloadPdf = async () => {
    if (!trace) return
    setPdfBusy(true)
    try {
      // Fetch by the unique jobId (not shortId/batchCode) so the PDF can't resolve to a different job.
      const blob = await apiGetBlob(`/trace/${encodeURIComponent(String(trace.job._id))}/pdf`)
      const fname = (trace.job.batchCode || trace.job.shortId || 'batch').trim()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `trace-${fname}.pdf`; a.click()
      URL.revokeObjectURL(url)
    } catch { setErr("Couldn't generate the PDF report.") }
    finally { setPdfBusy(false) }
  }

  const job = trace?.job
  const timeline = trace?.timeline ?? []

  // A stage's progress, derived from its steps: done = all complete, active = some complete/running,
  // pending = recorded but untouched, absent = no steps of that stage exist for this batch.
  const stageState = (id: StageId): 'done' | 'active' | 'pending' | 'absent' => {
    const ts = timeline.filter(t => stageForTask(t.taskType) === id)
    if (!ts.length) return 'absent'
    if (ts.every(t => t.status === 'done')) return 'done'
    if (ts.some(t => t.status === 'in_progress' || t.status === 'done')) return 'active'
    return 'pending'
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-3">
      <h1 className="font-semibold text-gray-900">Traceability</h1>
      <p className="text-xs text-gray-400">Enter a batch code, short ID, or PO number to see the full chronology for that batch.</p>

      <div className="bg-white rounded-lg p-3 shadow-sm flex gap-2">
        <input className="border border-gray-200 rounded px-2 py-1.5 text-sm flex-1" placeholder="Batch code, short ID (e.g. SH-7), or PO number"
          value={code} onChange={e => setCode(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()} />
        <button onClick={() => search()} disabled={loading}
          className="bg-gray-900 text-white rounded-lg px-4 py-1.5 text-sm font-semibold disabled:opacity-50">
          {loading ? 'Tracing…' : 'Trace'}</button>
      </div>

      {err && <p className="text-sm text-red-600">{err}</p>}

      {/* Disambiguation: the typed code matched several jobs (short codes wrap 1..99 and repeat).
          Pick the exact batch — tracing then goes by the unique jobId. */}
      {candidates && !trace && (
        <Card title={`${candidates.length} jobs match "${code.trim()}"`}>
          <p className="text-xs text-gray-500 mb-2">Short codes repeat over time. Pick the batch you mean:</p>
          <div className="divide-y divide-gray-100">
            {candidates.map(c => (
              <button key={c.jobId} onClick={() => traceJob(c.jobId)}
                className="w-full text-left py-2 hover:bg-gray-50 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-gray-800 truncate">
                    {c.shortId && <span className="font-mono font-semibold">{c.shortId}</span>}
                    {c.shortId ? ' · ' : ''}<span>{c.batchCode || 'no batch code'}</span>
                    {c.product ? <span className="text-gray-400"> · {c.product}</span> : ''}
                  </p>
                  <p className="text-[11px] text-gray-400 truncate">
                    {c.clientName ?? '—'}{c.poNumber ? ` · ${c.poNumber}` : ''}
                    {c.createdAt ? ` · created ${formatDate(c.createdAt)}` : ''}
                  </p>
                </div>
                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full shrink-0 capitalize bg-gray-100 text-gray-600">{pretty(c.status)}</span>
              </button>
            ))}
          </div>
        </Card>
      )}

      {trace && job && (
        <>
          {/* Batch identity */}
          <Card title="Batch">
            <div className="flex justify-between items-start gap-3">
              <div className="min-w-0">
                <h3 className="text-lg font-semibold text-gray-900 leading-tight">{job.product || 'Batch'}</h3>
                <p className="text-sm text-gray-500 mt-0.5">
                  Batch <span className="font-semibold text-gray-800">{job.batchCode || 'not released'}</span>
                  <span className="text-gray-300"> · </span>{job.shortId}
                </p>
              </div>
              <button onClick={downloadPdf} disabled={pdfBusy}
                className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold text-blue-600 border border-blue-200 rounded px-3 py-1.5 disabled:opacity-50">
                <FileText size={13} />{pdfBusy ? 'Generating…' : 'PDF report'}</button>
            </div>
            <dl className="grid grid-cols-2 gap-x-5 gap-y-1 mt-3">
              <Row label="Client">{job.clientShortName || job.clientName || '—'}</Row>
              <Row label="PO number">{job.poNumber || '—'}</Row>
              <Row label="Client SKU">{job.clientSku || '—'}</Row>
              <Row label="Quantity">{`${job.qty ?? '—'} ${job.unit ?? ''}`}</Row>
              <Row label="Grain">{trace.grain.variety ?? '—'}</Row>
              <Row label="Status">{pretty(job.status)}</Row>
              <Row label="Packed">{formatDateTime(job.mfgDate)}</Row>
              <Row label="Expiry">{formatDateTime(job.expiryDate)}</Row>
              <Row label="MRP">{job.mrp != null ? `₹${job.mrp}` : '—'}</Row>
            </dl>
            {trace.grain.lots.length > 0 ? (
              <div className="mt-3 border-t border-gray-100 pt-2">
                <p className="text-xs text-gray-400 mb-1">{job.productionMode === 'in_house' ? 'Grain lots consumed' : 'Source lots consumed'}</p>
                <div className="space-y-1">
                  {trace.grain.lots.map((l, i) => (
                    <div key={i} className="text-sm text-gray-800">
                      <span className="font-semibold">{l.lotId}</span>
                      <span className="text-gray-500"> · {l.kg.toLocaleString('en-IN')} kg</span>
                      {(l.vendorName || l.receivedAt || l.supplierBatchRef) && (
                        <span className="block text-xs text-gray-500">
                          {[l.vendorName, l.receivedAt ? `received ${formatDate(l.receivedAt)}` : null, l.supplierBatchRef ? `supplier ref ${l.supplierBatchRef}` : null].filter(Boolean).join(' · ')}
                        </span>
                      )}
                      {/* Inspection record: the same readings the PDF's Grain Inspection Record shows,
                          so an auditor on screen sees the numbers next to the evidence, not just photos. */}
                      {l.inspection && (l.inspection.result || l.inspection.moisture != null) && (
                        <div className="mt-1 rounded-lg bg-gray-50 border border-gray-100 px-2 py-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-gray-400">Inspection</span>
                            {l.inspection.result && (
                              <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                                l.inspection.result === 'pass' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
                              }`}>
                                {l.inspection.result === 'pass' ? 'PASS' : 'REJECTED'}
                              </span>
                            )}
                            {l.inspection.moisture != null && (
                              <span className="text-[11px] bg-white border border-gray-200 text-gray-700 rounded px-1.5 py-0.5">
                                <span className="text-gray-400">Moisture</span> {l.inspection.moisture}%
                              </span>
                            )}
                            {l.inspection.foreignMatter != null && (
                              <span className="text-[11px] bg-white border border-gray-200 text-gray-700 rounded px-1.5 py-0.5">
                                <span className="text-gray-400">Foreign matter</span> {l.inspection.foreignMatter}%
                              </span>
                            )}
                          </div>
                          {(l.inspection.inspectedByName || l.inspection.inspectedAt) && (
                            <p className="mt-0.5 text-[11px] text-gray-500">
                              {[l.inspection.inspectedByName, l.inspection.inspectedAt ? formatDateTime(l.inspection.inspectedAt) : null].filter(Boolean).join(' · ')}
                            </p>
                          )}
                          {!!l.inspection.photos?.length && (
                            <div className="mt-1.5">
                              <InspectionPhotoGallery photos={l.inspection.photos} disabled />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1 mt-3">
                No grain lot recorded for this batch — traced by variety only.
              </p>
            )}
            {(trace.whiteLabelSource?.length ?? 0) > 0 && (
              <div className="mt-3 border-t border-gray-100 pt-2">
                <p className="text-xs text-gray-400 mb-1">Sourced (white-labeled)</p>
                <div className="space-y-1">
                  {trace.whiteLabelSource!.map((s, i) => (
                    <div key={i} className="text-sm text-gray-800">
                      <span className="font-semibold">{s.batchCode || '—'}</span>
                      <span className="text-gray-500"> · {s.units.toLocaleString('en-IN')} units</span>
                      {(s.vendorName || s.receivedAt) && (
                        <span className="block text-xs text-gray-500">
                          {[s.vendorName, s.receivedAt ? `received ${formatDate(s.receivedAt)}` : null].filter(Boolean).join(' · ')}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Card>

          {/* Backward flour genealogy — the shared-pool draws that fed this batch, traced to their
              producing jobs. This is the pouch → grain-lot chain across the sieving boundary. */}
          <FlourDrawCard
            title="Flour sourced from"
            blurb="Intermediate flour this batch drew from the shared pool, traced to the jobs that produced it. Open a job to see its grain lots."
            draws={trace.flourDrawnFrom ?? []} />

          {/* Journey ribbon — the batch's path through the floor at a glance */}
          <Card title="Journey">
            <div className="flex items-start overflow-x-auto pb-1">
              {STAGES.map((st, i) => {
                const state = stageState(st.id)
                const reached = state === 'done' || state === 'active'
                return (
                  <Fragment key={st.id}>
                    <div className="flex flex-col items-center gap-1 shrink-0 w-14">
                      <div className={`size-9 rounded-full grid place-items-center ring-1 ${reached ? st.tint : 'bg-gray-50 text-gray-300 ring-gray-200'}`}>
                        {state === 'done' ? <Check size={17} /> : <st.Icon size={16} />}
                      </div>
                      <span className={`text-[10px] text-center leading-tight ${reached ? 'text-gray-600 font-medium' : 'text-gray-300'}`}>{st.label}</span>
                    </div>
                    {i < STAGES.length - 1 && (
                      <div className={`h-px flex-1 mt-[18px] min-w-4 ${stageState(st.id) === 'done' ? 'bg-gray-300' : 'bg-gray-200'}`} />
                    )}
                  </Fragment>
                )
              })}
            </div>
          </Card>

          {/* Independent lab testing. When nothing covers the batch the message is addressed to the
              CUSTOMER, not to us — it invites them to hold us to our own standard. */}
          {trace.externalLab && (
            <Card title="Independent laboratory testing" count={trace.externalLab.covering.length || undefined}>
              {trace.externalLab.covering.length > 0 ? (
                <>
                  <p className="text-[11px] text-gray-500 mb-2">
                    Attached in full to the PDF version of this report, exactly as the laboratory issued it.
                  </p>
                  {trace.externalLab.covering.map(r => (
                    <div key={r.id} className="border border-gray-200 rounded-lg px-2.5 py-2 mb-1.5 last:mb-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium text-gray-800">{r.lab}</span>
                        <a href={r.fileUrl} target="_blank" rel="noreferrer" className="text-xs text-blue-600">Open report</a>
                      </div>
                      <p className="text-[11px] text-gray-500">
                        Tested {formatDate(r.testedAt)} · valid to {formatDate(r.validUntil)}
                        {r.certificateNo ? ` · certificate ${r.certificateNo}` : ''}
                      </p>
                    </div>
                  ))}
                </>
              ) : (
                <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-2">
                  <p className="text-sm text-amber-900">
                    {trace.externalLab.lapsed
                      ? <>Last external test on <b>{formatDate(trace.externalLab.lapsed.testedAt)}</b> by {trace.externalLab.lapsed.lab} — past MillStory's standard.</>
                      : <>No independent laboratory test has been recorded for this product.</>}
                  </p>
                  <p className="text-sm text-amber-900 mt-1">
                    Please write to <b>{trace.externalLab.contactEmail}</b> and demand a report.
                  </p>
                </div>
              )}
            </Card>
          )}

          {/* Mill environment — compliance activity overlapping the production window. Prior-context
              rows are drawn dashed so they're never mistaken for activity during the batch. */}
          {trace.millEnvironment && (
            <Card title="Mill environment during production"
              count={trace.millEnvironment.inWindow.length}>
              {!trace.millEnvironment.window ? (
                <p className="text-sm text-gray-400">Production window not available — no started tasks.</p>
              ) : (
                <>
                  <p className="text-[11px] text-gray-500 mb-2">
                    {formatDateTime(trace.millEnvironment.window.from)} → {formatDateTime(trace.millEnvironment.window.to)}
                    <span className="text-gray-400"> · first task started → last task completed</span>
                  </p>
                  {(['maintenance', 'hygiene', 'pest'] as const).map(type => {
                    const during = trace.millEnvironment!.inWindow.filter(e => e.type === type)
                    const before = trace.millEnvironment!.prior.filter(e => e.type === type)
                    if (!during.length && !before.length) return null
                    return (
                      <div key={type} className="mb-3 last:mb-0">
                        <p className="text-[11px] font-semibold text-gray-600 mb-1">{COMPLIANCE_LABEL[type]}</p>
                        {before.map((e, i) => <ComplianceRow key={`p${i}`} entry={e} prior />)}
                        {during.map((e, i) => <ComplianceRow key={`d${i}`} entry={e} />)}
                      </div>
                    )
                  })}
                  {!trace.millEnvironment.inWindow.length && !trace.millEnvironment.prior.length && (
                    <p className="text-sm text-gray-400">No compliance activity recorded in or before this window.</p>
                  )}
                </>
              )}
            </Card>
          )}

          {/* Facility incidents around production — reactive tickets (broken machine, spill, pest)
              matched to the batch by time, with a 24h look-back for issues that led into the run. */}
          {trace.incidents && (
            <Card title="Incidents around production"
              count={trace.incidents.during.length + trace.incidents.prior.length}>
              {!trace.incidents.window ? (
                <p className="text-sm text-gray-400">Production window not available — no started tasks.</p>
              ) : (trace.incidents.during.length + trace.incidents.prior.length) === 0 ? (
                <p className="text-sm text-gray-400">No facility incidents recorded in or just before this window.</p>
              ) : (
                <>
                  {trace.incidents.prior.map(e => <IncidentRow key={e.id} entry={e} />)}
                  {trace.incidents.during.map(e => <IncidentRow key={e.id} entry={e} />)}
                </>
              )}
            </Card>
          )}

          {/* Step-by-step timeline */}
          <Card title="Process timeline" count={timeline.length}>
            {timeline.length === 0 && <p className="text-sm text-gray-400">No steps recorded.</p>}
            <ol className="relative">
              {timeline.map((s, i) => {
                const st = stageById(stageForTask(s.taskType))
                const chip = statusChip(s.status)
                const readings = readingsFrom(s.completionData)
                const dur = formatDuration(s.durationMinutes)
                return (
                  <li key={i} className="relative pl-11 pb-4 last:pb-0">
                    {i < timeline.length - 1 && <span className="absolute left-[17px] top-9 bottom-0 w-px bg-gray-200" />}
                    <span className={`absolute left-0 top-0 size-9 rounded-full grid place-items-center ring-1 ${st.tint}`}>
                      <st.Icon size={16} />
                    </span>
                    <div className="flex items-center justify-between gap-2 min-h-9">
                      <h3 className="text-sm font-semibold text-gray-900">{taskLabel(s.taskType)}</h3>
                      <span className={`shrink-0 text-[10px] font-medium px-2 py-0.5 rounded-full ${chip.cls}`}>{chip.text}</span>
                    </div>
                    <dl className="mt-1 space-y-0.5">
                      <Row label="Done by">{roleLabel(s.roleRequired)}{s.assignedToName ? ` · ${s.assignedToName}` : ''}</Row>
                      <Row label="When">{formatWhen(s.startedAt, s.completedAt)}{dur ? ` · ${dur}` : ''}</Row>
                      {readings.length > 0 && (
                        <Row label="Readings">
                          <span className="flex flex-wrap gap-1">
                            {readings.map((r, j) => (
                              <span key={j} className="text-[11px] bg-gray-100 text-gray-700 rounded px-1.5 py-0.5">
                                <span className="text-gray-400">{r.label}</span> {r.value}
                              </span>
                            ))}
                          </span>
                        </Row>
                      )}
                      {s.completionData?.sensoryNotes && <Row label="Sensory notes">{s.completionData.sensoryNotes}</Row>}
                      {([['appearance', 'Appearance'], ['aroma', 'Aroma'], ['tearability', 'Tearability'], ['mouthfeel', 'Mouthfeel'], ['taste', 'Taste']] as const)
                        .map(([k, label]) => s.completionData?.[k]
                          ? <Row key={k} label={label}>{String(s.completionData[k])}</Row> : null)}
                      {Array.isArray(s.completionData?.inspectionPhotos) && s.completionData.inspectionPhotos.length > 0 && (
                        <Row label="Photos">
                          <InspectionPhotoGallery photos={s.completionData.inspectionPhotos.map((p: any) => ({
                            url: String(p?.url ?? p ?? ''), tag: String(p?.tag ?? 'other'),
                            ...(p?.dateUnverified ? { dateUnverified: true } : {}),
                          })).filter((p: { url: string }) => p.url)} disabled />
                        </Row>
                      )}
                      {s.notes && <Row label="Note">{s.notes}</Row>}
                    </dl>
                  </li>
                )
              })}
            </ol>
          </Card>

          {/* Mill conditions */}
          {trace.millRuns.length > 0 && (
            <Card title="Mill conditions" count={trace.millRuns.length}>
              <div className="space-y-2">
                {trace.millRuns.map((m, i) => (
                  <div key={i} className="text-xs text-gray-600">
                    <p className="text-sm font-medium text-gray-800">Mill #{m.millNumber} <span className="text-gray-400 font-normal">· {pretty(m.status)}</span></p>
                    {(m.inRunChecks || []).map((c: any, j: number) => (
                      <p key={j}>{formatDateTime(c.at)} — temp {c.temperature}°C, {c.fineness}{c.remedied ? `, ${c.action}` : ''}{c.notes ? ` — ${c.notes}` : ''}</p>
                    ))}
                    {m.postClean && <p>Post-clean: {m.postClean.cleaned ? 'done' : 'pending'}{m.postClean.note ? ` — ${m.postClean.note}` : ''}</p>}
                  </div>
                ))}
              </div>
            </Card>
          )}

          {/* Sub-lots */}
          {trace.subLots.length > 0 && (
            <Card title="Sub-lots" count={trace.subLots.length}>
              {trace.subLots.map((s, i) => (
                <p key={i} className="text-xs text-gray-600">#{s.index} · {(s.kg ?? 0).toLocaleString('en-IN')} kg · {s.quality} · {pretty(s.status)}{s.notes ? ` · ${s.notes}` : ''}</p>
              ))}
            </Card>
          )}

          {/* Forward flour genealogy — where this batch's produced flour went once it entered the pool. */}
          <FlourDrawCard
            title="Flour supplied to"
            blurb="Where this batch's produced flour went — the jobs that later drew it from the shared pool."
            draws={trace.flourDrawnBy ?? []} />

          {/* Packing materials used */}
          <Card title="Packing materials used" count={trace.materialUsage.length}>
            {trace.materialUsage.length === 0 && <p className="text-sm text-gray-400">No movements recorded against this batch.</p>}
            {trace.materialUsage.map((u, i) => (
              <p key={i} className="text-xs text-gray-600">
                {u.materialId?.name || '—'}{u.materialId?.size ? ` (${u.materialId.size})` : ''} · {u.delta} {u.materialId?.unit || ''} · {pretty(u.reason)} · {formatDateTime(u.createdAt)}
              </p>
            ))}
          </Card>

          {/* Flags & alerts — split Open vs Resolved so an auditor sees what's still outstanding at a
              glance. "Open" is anything not yet resolved (an acknowledged flag is still open). */}
          {(() => {
            const isResolved = (f: any) => f.status === 'resolved'
            const sysOpen = trace.flags.system.filter((f: any) => !isResolved(f))
            const sysDone = trace.flags.system.filter(isResolved)
            const stkOpen = trace.flags.stockVariety.filter((f: any) => !isResolved(f))
            const stkDone = trace.flags.stockVariety.filter(isResolved)
            const total = trace.flags.system.length + trace.flags.stockVariety.length
            const openCount = sysOpen.length + stkOpen.length
            const doneCount = sysDone.length + stkDone.length
            const sysRow = (f: any, i: number) => (
              <p key={`s${i}`} className="text-xs text-gray-700">
                <span className="font-medium">{pretty(f.type)}</span> <span className="text-gray-400">· {f.severity} · {pretty(f.status)}</span> — {f.message} <span className="text-gray-400">· {formatDateTime(f.createdAt)}</span>
              </p>
            )
            const stkRow = (f: any, i: number) => (
              <p key={`k${i}`} className="text-xs text-gray-400">(variety-level) {f.grainVariety} declared empty by {f.declaredByName || '—'} · {pretty(f.status)} · {formatDateTime(f.createdAt)}</p>
            )
            return (
              <Card title="Flags & alerts" count={total}>
                {total === 0 && <p className="text-sm text-gray-400">No flags raised against this batch.</p>}
                {openCount > 0 && (
                  <div className="mb-3 last:mb-0">
                    <p className="text-[11px] font-semibold text-gray-600 mb-1">Open · {openCount}</p>
                    {sysOpen.map(sysRow)}
                    {stkOpen.map(stkRow)}
                  </div>
                )}
                {doneCount > 0 && (
                  <div className="mb-3 last:mb-0">
                    <p className="text-[11px] font-semibold text-gray-400 mb-1">Resolved · {doneCount}</p>
                    {sysDone.map(sysRow)}
                    {stkDone.map(stkRow)}
                  </div>
                )}
              </Card>
            )
          })()}

          {/* Dispatch */}
          <Card title="Dispatch">
            {!trace.dispatch ? <p className="text-sm text-gray-400">Not yet dispatched.</p> : (
              <dl className="space-y-0.5">
                <Row label="Challan">{trace.dispatch.challanNo || '—'}</Row>
                <Row label="Invoice">{trace.dispatch.invoiceNo || '—'}</Row>
                <Row label="Dispatched">{formatDateTime(trace.dispatch.dispatchedAt)}{trace.dispatch.dispatchedBy ? ` · by ${trace.dispatch.dispatchedBy}` : ''}</Row>
                <Row label="Driver">{`${trace.dispatch.driverName || '—'} ${trace.dispatch.driverPhone || ''}`.trim()}</Row>
                <Row label="Truck">{trace.dispatch.truckPlate || '—'}</Row>
                <Row label="Totals">{`${trace.dispatch.cartons ?? '—'} cartons · ${trace.dispatch.units ?? '—'} units · ${trace.dispatch.weightKg ?? '—'} kg`}</Row>
              </dl>
            )}
          </Card>
        </>
      )}
    </div>
  )
}
