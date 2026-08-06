import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { getInvoiceDrafts, uploadInvoice } from './api'
import type { InvoiceDraft } from './api'

export default function VendorInvoiceUploadPage() {
  const nav = useNavigate()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [alreadyConfirmed, setAlreadyConfirmed] = useState(false)
  const [drafts, setDrafts] = useState<InvoiceDraft[]>([])

  useEffect(() => {
    getInvoiceDrafts()
      .then(list => setDrafts(list.filter(d => d.status === 'review')))
      .catch(() => { /* non-fatal */ })
  }, [])

  const upload = async (dataBase64: string, force: boolean) => {
    setBusy(true); setErr(null); setAlreadyConfirmed(false)
    try {
      const result = await uploadInvoice(dataBase64, force)
      if ('_id' in result) {
        nav('/raw-materials/invoices/review/' + result._id)
      } else {
        try {
          const body = result as { error: string; draftId?: string }
          if (body.error === 'invoice_already_confirmed') { setAlreadyConfirmed(true); return }
        } catch { /* unexpected shape */ }
        setErr("Couldn't parse the invoice. Check it's a text PDF, the Anthropic key is set, and the backend is connected.")
      }
    } catch (e: any) {
      try {
        const body = JSON.parse(e?.message ?? '{}')
        if (body.error === 'invoice_already_confirmed') { setAlreadyConfirmed(true); return }
      } catch { /* not JSON */ }
      setErr("Couldn't parse the invoice. Check it's a text PDF, the Anthropic key is set, and the backend is connected.")
    } finally { setBusy(false) }
  }

  const onFile = async (file: File) => {
    const dataBase64 = await new Promise<string>((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
      r.onerror = reject
      r.readAsDataURL(file)
    })
    upload(dataBase64, false)
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-4">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Ingest Vendor Invoice</h1>
        <button onClick={() => nav('/purchasing?type=raw')} className="text-sm text-gray-500">← Raw Material POs</button>
      </div>
      <div className="bg-white rounded-lg p-6 shadow-sm text-center">
        <p className="text-sm text-gray-600 mb-3">Upload a vendor invoice PDF. Claude parses it and proposes a mapping for each line — you review before stock is updated.</p>
        <label className={`inline-block rounded-lg px-5 py-2.5 text-sm font-semibold cursor-pointer ${busy ? 'bg-gray-200 text-gray-400' : 'bg-gray-900 text-white'}`}>
          {busy ? 'Parsing invoice with Claude…' : 'Choose PDF'}
          <input type="file" accept="application/pdf" className="hidden" disabled={busy}
            onChange={e => e.target.files?.[0] && onFile(e.target.files[0])} />
        </label>
        {err && <p className="text-xs text-red-600 mt-3">{err}</p>}
      </div>

      {alreadyConfirmed && (
        <div className="bg-amber-50 border border-amber-300 rounded-lg p-4 text-sm">
          <p className="text-amber-900 font-semibold">This invoice was already confirmed</p>
        </div>
      )}

      {drafts.length > 0 && (
        <div className="bg-white rounded-lg shadow-sm divide-y divide-gray-100">
          <p className="px-4 pt-3 pb-2 text-xs font-semibold text-gray-500 uppercase tracking-wide">In-review drafts</p>
          {drafts.map(d => (
            <div key={d._id} className="flex items-center justify-between px-4 py-3">
              <div>
                <p className="text-sm font-medium text-gray-900">{d.invoiceNumber}</p>
                <p className="text-xs text-gray-500">{d.vendorName}{d.date ? ` · ${d.date}` : ''}</p>
              </div>
              <button
                onClick={() => nav('/raw-materials/invoices/review/' + d._id)}
                className="text-xs font-semibold text-blue-600 hover:underline">
                Resume →
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
