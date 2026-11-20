import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiPost } from '../api/client'

interface AggLine { clientSku: string; qty: number; productLabel?: string; packSizeGrams?: number }
interface SourcePo { poNumber?: string; lines?: { clientSku: string; qty: number }[] }
interface Run { _id: string; poNumber?: string; clientName?: string; sourcePos?: SourcePo[]; lines?: AggLine[] }
interface Blocked { poNumber?: string; jobCount?: number }

function fileToB64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
    r.onerror = reject
    r.readAsDataURL(file)
  })
}

export default function PoUploadPage() {
  const nav = useNavigate()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [blocked, setBlocked] = useState<Blocked | null>(null)
  const [pending, setPending] = useState<string | null>(null) // base64 held for a force re-upload
  const [run, setRun] = useState<Run | null>(null)             // the in-progress run (PO-A, then PO-B…)

  // First PO of a run (or a forced re-ingest). On success we HOLD the run here so the manager can add
  // more POs before reviewing — adding is only possible during this upload session.
  const upload = async (dataBase64: string, force: boolean) => {
    setBusy(true); setErr(null); setBlocked(null)
    try {
      const draft = await apiPost<Run>('/po/upload', { dataBase64, force })
      setRun(draft)
    } catch (e: any) {
      try {
        const body = JSON.parse(e?.message ?? '{}')
        if (body.error === 'po_already_created') { setBlocked({ poNumber: body.poNumber, jobCount: body.jobCount }); return }
        if (body.error === 'in_multi_po_run') { setErr(`PO ${body.poNumber} is already in MFlow, inside Sales Order ${body.runLabel ?? ''} with other POs. Replacing it would wipe those too — open that Sales Order instead.`); return }
        if (body.error === 'po_already_completed') { setErr(`PO ${body.poNumber} was already produced and dispatched (run ${body.runLabel ?? ''}). Re-uploading it would duplicate that work, so it was blocked.`); return }
      } catch { /* not JSON */ }
      // A big PO from a NEW client can outlive the 60s Firebase Hosting rewrite timeout even though the
      // backend goes on to save the draft — so a failure here is NOT proof that nothing happened. Say so,
      // and point at the PO list, rather than asserting a parse failure we can't actually confirm.
      setErr("Upload failed — but check Sales Orders before retrying: a slow PO can still have been saved. If it isn't there, confirm it's a text PDF and try again.")
    } finally { setBusy(false) }
  }


  const onFirstFile = async (file: File) => { const b = await fileToB64(file); setPending(b); upload(b, false) }
  const totalUnits = (run?.lines ?? []).reduce((s, l) => s + (l.qty || 0), 0)

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-md mx-auto space-y-4">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Ingest Sales Order</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-ink-soft">← Admin</button>
      </div>

      {!run && (
        <div className="bg-surface rounded-lg p-6 shadow-sm text-center">
          <p className="text-sm text-ink-soft mb-3">Upload a purchase-order PDF. Claude parses it (any format) and proposes a mapping for each line — you review before jobs are created.</p>
          <label className={`inline-block rounded-lg px-5 py-2.5 text-sm font-semibold cursor-pointer ${busy ? 'bg-line text-ink-faint' : 'bg-ink text-canvas'}`}>
            {busy ? 'Parsing PO with Claude…' : 'Choose PDF'}
            <input type="file" accept="application/pdf" className="hidden" disabled={busy}
              onChange={e => e.target.files?.[0] && onFirstFile(e.target.files[0])} />
          </label>
          {err && <p className="text-xs text-bad mt-3">{err}</p>}
        </div>
      )}

      {blocked && (
        <div className="bg-warn-soft border border-warn rounded-lg p-4 text-sm">
          <p className="text-warn font-semibold">Already ingested</p>
          <p className="text-xs text-warn mt-1">
            <b>{blocked.poNumber}</b> was already ingested and {blocked.jobCount} job{blocked.jobCount === 1 ? '' : 's'} created.
            Re-ingesting will <b>erase {blocked.jobCount === 1 ? 'that job' : `those ${blocked.jobCount} jobs`} and their progress</b>, then replace this Sales Order with the new upload.
          </p>
          <button onClick={() => pending && upload(pending, true)} disabled={busy}
            className="mt-2 text-xs font-semibold text-white bg-warn rounded px-3 py-1.5 disabled:opacity-50">
            Overwrite (erase progress)</button>
        </div>
      )}

      {run && (
        <div className="bg-surface rounded-lg p-4 shadow-sm space-y-3">
          <div>
            <p className="font-semibold text-ink text-sm">{run.clientName ?? 'Run'}</p>
            <p className="text-xs text-ink-soft">
              {run.lines?.length ?? 0} line{(run.lines?.length ?? 0) === 1 ? '' : 's'} · {totalUnits} units
            </p>
          </div>

          {/* Member POs — each warehouse's PO, kept distinct for the dispatch split. */}
          <ul className="text-xs text-ink-soft space-y-1">
            {(run.sourcePos ?? []).map((s, i) => (
              <li key={i} className="flex justify-between border-b border-line-soft pb-1">
                <span className="font-medium">{s.poNumber ?? '—'}</span>
                <span className="text-ink-soft">{s.lines?.length ?? 0} lines · {(s.lines ?? []).reduce((a, l) => a + (l.qty || 0), 0)} units</span>
              </li>
            ))}
          </ul>


          <div className="flex gap-2">
            {/* Every PO is its own Sales Order (Tahsin 2026-11-20): another PO is simply another upload. */}
            <button type="button" onClick={() => { setRun(null); setErr(null) }} disabled={busy}
              className="flex-1 rounded-lg px-3 py-2 text-sm font-semibold border border-line bg-surface text-ink disabled:opacity-50">
              Upload another PO
            </button>
            <button onClick={() => nav(`/po/review/${run._id}`)} disabled={busy}
              className="flex-1 rounded-lg px-3 py-2 text-sm font-semibold text-canvas bg-ink disabled:opacity-50">
              Review →
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
