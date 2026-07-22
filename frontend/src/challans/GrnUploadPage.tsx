import { useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'

type Resolution = 'matched' | 'no_po' | 'ambiguous' | 'duplicate'
interface Candidate { poNumber: string; clientGstin: string; clientName: string | null }
interface Row {
  fileName?: string; fileHash: string; parsedPoNumber: string | null
  resolution: Resolution; matchedPo?: Candidate; candidatePos?: Candidate[]
  error?: string
  // operator edits:
  poNumber: string; clientGstin: string
  committed?: 'ok' | string    // 'ok' or an error code
}

const badge: Record<Resolution, string> = {
  matched: 'bg-green-100 text-green-700', no_po: 'bg-amber-100 text-amber-700',
  ambiguous: 'bg-amber-100 text-amber-700', duplicate: 'bg-gray-200 text-gray-600',
}

async function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const rd = new FileReader()
    rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
    rd.onerror = () => reject(new Error('file_read_failed'))
    rd.readAsDataURL(file)
  })
}

export default function GrnUploadPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [rows, setRows] = useState<Row[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function onFiles(files: FileList | null) {
    if (!files?.length) return
    setBusy(true); setErr('')
    try {
      const payload = await Promise.all([...files].map(async f => ({
        fileName: f.name, fileUrl: await uploadGrnPdf(f, orgId), dataBase64: await toBase64(f),
      })))
      const { results } = await apiPost<{ results: any[] }>('/grn/resolve', { files: payload })
      // Append to the table (dedupe by fileHash) so selecting a second batch of files doesn't wipe the
      // first batch's rows — including any manually-fixed or already-committed ones. An empty fileHash
      // (e.g. a no_file error) can't dedupe, so those just append.
      const mapped: Row[] = results.map(r => ({
        ...r,
        poNumber: r.matchedPo?.poNumber ?? r.parsedPoNumber ?? '',
        clientGstin: r.matchedPo?.clientGstin ?? r.candidatePos?.[0]?.clientGstin ?? '',
      }))
      setRows(prev => {
        const next = [...prev]
        for (const row of mapped) {
          const i = row.fileHash ? next.findIndex(x => x.fileHash === row.fileHash) : -1
          if (i >= 0) next[i] = row; else next.push(row)
        }
        return next
      })
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  function edit(i: number, patch: Partial<Row>) {
    setRows(rs => rs.map((r, j) => j === i ? { ...r, ...patch } : r))
  }

  const canCommit = (r: Row) => r.resolution !== 'duplicate' && !!r.poNumber.trim() && !!r.clientGstin.trim() && r.committed !== 'ok'

  async function commitAll() {
    setBusy(true); setErr('')
    try {
      const items = rows.filter(canCommit).map(r => ({ fileHash: r.fileHash, poNumber: r.poNumber.trim(), clientGstin: r.clientGstin.trim() }))
      if (!items.length) return
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string }[] }>('/grn/commit', { items })
      const byHash = new Map(results.map(x => [x.fileHash, x]))
      setRows(rs => rs.map(r => {
        const res = byHash.get(r.fileHash)
        return res ? { ...r, committed: res.ok ? 'ok' : (res.error ?? 'failed') } : r
      }))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  return (
    <div className="p-4 max-w-4xl mx-auto">
      <h1 className="text-lg font-semibold mb-1">Upload GRNs</h1>
      <p className="text-xs text-gray-400 mb-3">Drop one or many client GRN PDFs. Each is matched to its PO by the PO number on the document. Fix any that can't be matched, then commit.</p>

      <label className="inline-block px-3 py-2 rounded bg-gray-800 text-white text-sm cursor-pointer">
        {busy ? 'Working…' : 'Choose GRN PDFs'}
        <input type="file" accept="application/pdf" multiple className="hidden" disabled={busy}
          onChange={e => onFiles(e.target.files)} />
      </label>
      {err && <p className="text-sm text-red-600 mt-2">{err}</p>}

      {rows.length > 0 && (
        <>
          <div className="overflow-x-auto border border-gray-100 rounded mt-4">
            <table className="w-full">
              <thead className="bg-gray-50"><tr>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">File</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Parsed PO</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Match</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">PO / Client</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Result</th>
              </tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.fileHash || i} className="border-t border-gray-100 align-top">
                    <td className="px-3 py-2 text-sm">{r.fileName ?? '—'}</td>
                    <td className="px-3 py-2 text-sm">{r.parsedPoNumber ?? <span className="text-gray-400">none</span>}</td>
                    <td className="px-3 py-2 text-sm">
                      <span className={`px-2 py-0.5 rounded text-xs ${badge[r.resolution]}`}>{r.resolution}</span>
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.resolution === 'matched' || r.resolution === 'duplicate'
                        ? <span>{r.poNumber} · <span className="text-gray-500">{r.matchedPo?.clientName ?? r.clientGstin}</span></span>
                        : r.resolution === 'ambiguous'
                          ? <select className="border rounded px-1 py-0.5 text-sm" value={r.clientGstin}
                              onChange={e => { const c = r.candidatePos?.find(x => x.clientGstin === e.target.value); edit(i, { clientGstin: e.target.value, poNumber: c?.poNumber ?? r.poNumber }) }}>
                              {(r.candidatePos ?? []).map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.poNumber} · {c.clientName ?? c.clientGstin}</option>)}
                            </select>
                          : <div className="flex gap-1">
                              <input className="border rounded px-1 py-0.5 text-sm w-28" placeholder="PO number" value={r.poNumber} onChange={e => edit(i, { poNumber: e.target.value })} />
                              <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={r.clientGstin} onChange={e => edit(i, { clientGstin: e.target.value })} />
                            </div>}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.committed === 'ok' ? <span className="text-green-600">✓ committed</span>
                        : r.committed ? <span className="text-red-600">{r.committed}</span>
                        : r.resolution === 'duplicate' ? <span className="text-gray-400">already uploaded</span>
                        : r.error ? <span className="text-red-600">{r.error}</span>
                        : <span className="text-gray-400">ready</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button onClick={commitAll} disabled={busy || !rows.some(canCommit)}
            className="mt-3 px-4 py-2 rounded bg-blue-600 text-white text-sm disabled:opacity-50">
            {busy ? 'Committing…' : `Commit ${rows.filter(canCommit).length} GRN(s)`}
          </button>
        </>
      )}
    </div>
  )
}
