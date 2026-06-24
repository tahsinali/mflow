import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiPost } from '../api/client'

interface Blocked { poNumber?: string; jobCount?: number }

export default function PoUploadPage() {
  const nav = useNavigate()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [blocked, setBlocked] = useState<Blocked | null>(null)
  const [pending, setPending] = useState<string | null>(null) // base64 held for a force re-upload

  const upload = async (dataBase64: string, force: boolean) => {
    setBusy(true); setErr(null); setBlocked(null)
    try {
      const draft = await apiPost<{ _id: string }>('/po/upload', { dataBase64, force })
      nav(`/po/review/${draft._id}`)
    } catch (e: any) {
      try {
        const body = JSON.parse(e?.message ?? '{}')
        if (body.error === 'po_already_created') { setBlocked({ poNumber: body.poNumber, jobCount: body.jobCount }); return }
      } catch { /* not JSON */ }
      setErr("Couldn't parse the PO. Check it's a text PDF, the Anthropic key is set, and the backend is connected.")
    } finally { setBusy(false) }
  }

  const onFile = async (file: File) => {
    const dataBase64 = await new Promise<string>((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
      r.onerror = reject
      r.readAsDataURL(file)
    })
    setPending(dataBase64)
    upload(dataBase64, false)
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-4">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Ingest PO</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      <div className="bg-white rounded-lg p-6 shadow-sm text-center">
        <p className="text-sm text-gray-600 mb-3">Upload a purchase-order PDF. Claude parses it (any format) and proposes a mapping for each line — you review before jobs are created.</p>
        <label className={`inline-block rounded-lg px-5 py-2.5 text-sm font-semibold cursor-pointer ${busy ? 'bg-gray-200 text-gray-400' : 'bg-gray-900 text-white'}`}>
          {busy ? 'Parsing PO with Claude…' : 'Choose PDF'}
          <input type="file" accept="application/pdf" className="hidden" disabled={busy}
            onChange={e => e.target.files?.[0] && onFile(e.target.files[0])} />
        </label>
        {err && <p className="text-xs text-red-600 mt-3">{err}</p>}
      </div>

      {blocked && (
        <div className="bg-amber-50 border border-amber-300 rounded-lg p-4 text-sm">
          <p className="text-amber-900 font-semibold">Already ingested</p>
          <p className="text-xs text-amber-800 mt-1">
            <b>{blocked.poNumber}</b> was already ingested and {blocked.jobCount} job{blocked.jobCount === 1 ? '' : 's'} created.
            Re-ingesting will <b>erase {blocked.jobCount === 1 ? 'that job' : `those ${blocked.jobCount} jobs`} and their progress</b>, then replace this PO with the new upload.
          </p>
          <button onClick={() => pending && upload(pending, true)} disabled={busy}
            className="mt-2 text-xs font-semibold text-white bg-amber-600 rounded px-3 py-1.5 disabled:opacity-50">
            Overwrite (erase progress)</button>
        </div>
      )}
    </div>
  )
}
