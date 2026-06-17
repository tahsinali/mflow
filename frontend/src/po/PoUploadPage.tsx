import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiPost } from '../api/client'

export default function PoUploadPage() {
  const nav = useNavigate()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const onFile = async (file: File) => {
    setBusy(true); setErr(null)
    try {
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
        r.onerror = reject
        r.readAsDataURL(file)
      })
      const draft = await apiPost<{ _id: string }>('/po/upload', { dataBase64 })
      nav(`/po/review/${draft._id}`)
    } catch {
      setErr("Couldn't parse the PO. Check it's a text PDF, the Anthropic key is set, and the backend is connected.")
    } finally { setBusy(false) }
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
    </div>
  )
}
