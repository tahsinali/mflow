import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiDelete } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadPhoto } from '../photos/uploadPhoto'

// Independent laboratory reports. We record WHO tested, WHEN, and WHICH finished goods it vouches
// for — and the document itself. No verdict or remarks: these tests measure different things from our
// in-house checks, so the report is published as issued and the reader draws their own conclusions.

interface LabTest {
  _id: string; lab: string; certificateNo: string; testedAt: string; validUntil: string
  grainLotId: string; appliesToProducts: string[]; fileUrl: string; fileName: string
  uploadedByName?: string; expired: boolean
}

const fmt = (iso: string) =>
  new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })

export default function LabReportsPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [tests, setTests] = useState<LabTest[]>([])
  const [products, setProducts] = useState<string[]>([])
  const [lots, setLots] = useState<string[]>([])
  const [validityMonths, setValidityMonths] = useState(3)
  const [form, setForm] = useState({ lab: '', certificateNo: '', testedAt: '', grainLotId: '' })
  const [chosen, setChosen] = useState<string[]>([])
  const [file, setFile] = useState<{ url: string; name: string } | null>(null)
  const [uploading, setUploading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)

  const load = async () => {
    const r = await apiGet<{ tests: LabTest[]; validityMonths: number }>('/lab-tests')
    setTests(r.tests); setValidityMonths(r.validityMonths)
  }
  useEffect(() => {
    load().catch(() => setErr("Couldn't load reports."))
    apiGet<any[]>('/product-config').then(c => setProducts((c ?? []).map(x => String(x.productKey)).sort())).catch(() => {})
    apiGet<{ items: { lotId: string }[] }>('/raw-materials/lots?filter=category=grain')
      .then(r => setLots((r.items ?? []).map(l => l.lotId).slice(0, 200))).catch(() => {})
  }, [])

  const pickFile = async (f: File) => {
    setUploading(true); setErr(null)
    try {
      // PDFs live under their own storage prefix — the only one that accepts application/pdf.
      setFile({ url: await uploadPhoto(f, orgId, 'lab-reports'), name: f.name })
    } catch {
      setErr('Upload failed — check the connection and try again.')
    } finally { setUploading(false) }
  }

  const submit = async () => {
    if (!file) { setErr('Attach the laboratory report.'); return }
    if (!chosen.length) { setErr('Choose at least one product this report covers.'); return }
    setBusy(true); setErr(null); setMsg(null)
    try {
      await apiPost('/lab-tests', { ...form, appliesToProducts: chosen, fileUrl: file.url, fileName: file.name })
      setMsg(`Report saved — covers ${chosen.length} product(s) for ${validityMonths} months.`)
      setForm({ lab: '', certificateNo: '', testedAt: '', grainLotId: '' }); setChosen([]); setFile(null)
      await load()
    } catch {
      setErr("Couldn't save the report — check the lab name and test date.")
    } finally { setBusy(false) }
  }

  const remove = async (t: LabTest) => {
    setBusy(true)
    try { await apiDelete(`/lab-tests/${t._id}`); await load() }
    catch { setErr("Couldn't delete that report.") }
    finally { setBusy(false) }
  }

  const toggle = (p: string) =>
    setChosen(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p])

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-3xl mx-auto">
      <h1 className="font-semibold text-gray-900">Independent Lab Reports</h1>
      <p className="text-xs text-gray-500">
        The full report is attached to the traceability document for every batch of the products you
        select, for {validityMonths} months from the test date. We publish it as issued — no summary,
        no verdict. Once it lapses, traceability reports tell customers to write in and ask for a new one.
      </p>

      {err && <p className="text-xs text-red-600">{err}</p>}
      {msg && <p className="text-xs text-green-700">{msg}</p>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="text-xs font-semibold text-gray-600">Upload a report</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs text-gray-600">Laboratory
            <input value={form.lab} onChange={e => setForm({ ...form, lab: e.target.value })}
              placeholder="e.g. Eurofins India"
              className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" />
          </label>
          <label className="block text-xs text-gray-600">Certificate no. (optional)
            <input value={form.certificateNo} onChange={e => setForm({ ...form, certificateNo: e.target.value })}
              className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" />
          </label>
          <label className="block text-xs text-gray-600">Test date
            <input type="date" value={form.testedAt} onChange={e => setForm({ ...form, testedAt: e.target.value })}
              className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" />
          </label>
          <label className="block text-xs text-gray-600">Grain lot sampled (internal)
            <input list="lotopts" value={form.grainLotId} onChange={e => setForm({ ...form, grainLotId: e.target.value })}
              placeholder="e.g. GRN-SH-002"
              className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" />
            <datalist id="lotopts">{lots.map(l => <option key={l} value={l} />)}</datalist>
          </label>
        </div>

        <div>
          <p className="text-xs text-gray-600 mb-1">Covers these finished goods</p>
          <div className="flex flex-wrap gap-1.5">
            {products.map(p => (
              <button key={p} type="button" onClick={() => toggle(p)}
                className={`text-xs px-2 py-1 rounded-full border ${
                  chosen.includes(p) ? 'bg-gray-900 text-white border-gray-900' : 'border-gray-200 text-gray-700'}`}>
                {p}
              </button>
            ))}
            {!products.length && <span className="text-xs text-gray-400">No products configured.</span>}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <label className={`rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 ${uploading ? 'opacity-40' : 'cursor-pointer'}`}>
            {file ? 'Replace report' : 'Attach report (PDF)'}
            <input type="file" accept="application/pdf,image/*" hidden disabled={uploading}
              onChange={e => { const f = e.target.files?.[0]; if (f) void pickFile(f); e.target.value = '' }} />
          </label>
          {uploading && <span className="text-xs text-gray-500">Uploading…</span>}
          {file && <span className="text-xs text-green-700">{file.name}</span>}
        </div>

        <button onClick={submit} disabled={busy || uploading}
          className="w-full bg-green-600 text-white rounded-lg py-2.5 text-sm font-medium disabled:opacity-50">
          {busy ? 'Saving…' : 'Save report'}
        </button>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="text-xs font-semibold text-gray-600 mb-2">Reports on file</p>
        {!tests.length && <p className="text-sm text-gray-400">None yet.</p>}
        {tests.map(t => (
          <div key={t._id} className="border-t border-gray-100 py-2 first:border-t-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-medium text-gray-800">{t.lab}</span>
              <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                t.expired ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>
                {t.expired ? 'Expired' : 'Current'}
              </span>
              <a href={t.fileUrl} target="_blank" rel="noreferrer" className="text-xs text-blue-600">Open report</a>
              <button onClick={() => remove(t)} disabled={busy} className="text-xs text-red-600 ml-auto disabled:opacity-40">Delete</button>
            </div>
            <p className="text-[11px] text-gray-500">
              Tested {fmt(t.testedAt)} · valid to {fmt(t.validUntil)}
              {t.certificateNo ? ` · cert ${t.certificateNo}` : ''}
              {t.grainLotId ? ` · lot ${t.grainLotId}` : ''}
            </p>
            <p className="text-[11px] text-gray-500">Covers: {t.appliesToProducts.join(', ')}</p>
          </div>
        ))}
      </div>
    </div>
  )
}
