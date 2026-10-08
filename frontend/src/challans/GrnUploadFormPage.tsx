import { Fragment, useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'

type Resolution = 'matched' | 'no_po' | 'ambiguous' | 'duplicate'
interface Candidate { poNumber: string; clientGstin: string; clientName: string | null; clientShortName?: string | null }
interface UploadLine { clientSku: string; receivedQty: number; damagedQty: number | null; rejectedQty: number | null }
interface Row {
  fileName?: string; fileHash: string; parsedPoNumber: string | null
  resolution: Resolution; matchedPo?: Candidate; candidatePos?: Candidate[]
  error?: string
  parsedLines?: UploadLine[]
  parsedClient?: { name: string | null; gstin: string | null }
  dispatched?: { clientSku: string; dispatchedUnits: number }[]   // units we shipped per SKU (matched PO)
  skuValidation?: { unknown: { clientSku: string; suggestion: string | null }[] }   // parsed SKUs not in the client's master (likely LLM mis-reads)
  // operator edits:
  poNumber: string; clientGstin: string
  committed?: 'ok' | 'billing' | string    // 'ok', 'billing' (counted on B2B Billing only — PO not in MFlow), or an error code
  receiptId?: string           // the GrnReceipt this committed into — lets the row offer an inline "Undo"
}

const badge: Record<Resolution, string> = {
  matched: 'bg-good-soft text-good', no_po: 'bg-warn-soft text-warn',
  ambiguous: 'bg-warn-soft text-warn', duplicate: 'bg-line text-ink-soft',
}

// Translate a commit error code into operator-facing text. Anything unrecognised falls back to the raw code.
function friendlyGrnError(code: string): string {
  if (code === 'po_not_found') return "That PO number doesn't match any PO for this client — check the number and GSTIN."
  if (code === 'parse_expired') return 'Parse expired — re-select this file and try again.'
  if (code === 'same_po') return 'That is already the PO this document is filed under.'
  if (code === 'no_client') return 'No client GSTIN on the document — type the client GSTIN, then try again.'
  if (code === 'duplicate_grn') return 'This GRN is already counted on B2B Billing.'
  return code
}

async function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const rd = new FileReader()
    rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
    rd.onerror = () => reject(new Error('file_read_failed'))
    rd.readAsDataURL(file)
  })
}

// Upload/parse/commit GRN documents against a PO. Reconciliation + close live on the Sales Order
// Dispatcher (see SalesOrderDispatcherPage.tsx), which links here — this page is just the ingest
// step, not in the main nav itself.
export default function GrnUploadFormPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [rows, setRows] = useState<Row[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [openUpload, setOpenUpload] = useState<Record<string, boolean>>({})   // expanded review rows
  const [editingMatch, setEditingMatch] = useState<Record<string, boolean>>({})   // matched/ambiguous rows the operator is overriding to a different PO

  // Re-commit ONE upload row past the content-duplicate warning (operator confirms a genuine reship).
  async function confirmDuplicate(fileHash: string) {
    const row = rows.find(r => r.fileHash === fileHash)
    if (!row) return
    setBusy(true); setErr('')
    try {
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string; receiptId?: string }[] }>('/grn/commit',
        { items: [{ fileHash: row.fileHash, poNumber: row.poNumber.trim(), clientGstin: row.clientGstin.trim(), confirmDuplicate: true }] })
      const res = results[0]
      setRows(rs => rs.map(r => r.fileHash === fileHash ? { ...r, committed: res?.ok ? 'ok' : (res?.error ?? 'failed'), receiptId: res?.receiptId } : r))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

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

  // Discard an uploaded-but-not-yet-committed row (wrong file selected, or you've decided not to file it).
  // Purely local — nothing has touched the PO/reconciliation yet, so there's nothing server-side to undo.
  function removeRow(i: number) {
    setRows(rs => rs.filter((_, j) => j !== i))
  }

  // Undo an already-committed row from right here in the upload table. The commit already deleted the
  // parse cache for this file, so re-committing afterwards isn't possible from this row — drop it from
  // the table too; re-upload the file if you need to re-file it.
  async function undoRowCommit(i: number) {
    const row = rows[i]
    if (!row.receiptId) return
    if (!window.confirm('Undo this commit? The GRN will be removed and reconciliation recomputed for its PO.')) return
    setErr('')
    try {
      await apiPost(`/challans/grn-list/${row.receiptId}/remove`, { fileHash: row.fileHash })
      setRows(rs => rs.filter((_, j) => j !== i))
    } catch (e) { setErr(String((e as Error).message ?? e)) }
  }

  // The GRN's PO was never entered in MFlow (PO ingestion missed). Count it on B2B Billing anyway — the GRN is the
  // billing source of truth — without attaching it to any PO. Uses the GSTIN printed on the GRN, else the typed one.
  async function fileBillingOnly(i: number) {
    const row = rows[i]
    setBusy(true); setErr('')
    try {
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string }[] }>('/grn/commit',
        { items: [{ fileHash: row.fileHash, billingOnly: true, clientGstin: row.clientGstin.trim() }] })
      const res = results[0]
      setRows(rs => rs.map((r, j) => j === i ? { ...r, committed: res?.ok ? 'billing' : (res?.error ?? 'failed') } : r))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  const done = (r: Row) => r.committed === 'ok' || r.committed === 'billing'
  const canCommit = (r: Row) => r.resolution !== 'duplicate' && !!r.poNumber.trim() && !!r.clientGstin.trim() && !done(r)

  async function commitAll() {
    setBusy(true); setErr('')
    try {
      const items = rows.filter(canCommit).map(r => ({ fileHash: r.fileHash, poNumber: r.poNumber.trim(), clientGstin: r.clientGstin.trim() }))
      if (!items.length) return
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string; receiptId?: string }[] }>('/grn/commit', { items })
      const byHash = new Map(results.map(x => [x.fileHash, x]))
      setRows(rs => rs.map(r => {
        const res = byHash.get(r.fileHash)
        return res ? { ...r, committed: res.ok ? 'ok' : (res.error ?? 'failed'), receiptId: res.receiptId } : r
      }))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <h1 className="text-lg font-semibold mb-1">Upload GRN</h1>
      <p className="text-xs text-ink-faint mb-3">Drop one or many client GRNs (PDF, Excel, or CSV). Each is matched to its PO by the PO number on the document. Fix any that can't be matched — or hit "change" to correct one the system matched wrongly — then commit. If the PO was never entered in MFlow, "bill only" still counts the GRN on B2B Billing. Reconciliation and PO close-out live on the <a href="/sales-order-dispatcher" className="text-accent hover:underline">Sales Order Dispatcher</a>.</p>

      <label className="inline-block px-3 py-2 rounded bg-ink text-canvas text-sm cursor-pointer">
        {busy ? 'Working…' : 'Choose GRN files'}
        <input type="file" accept=".pdf,application/pdf,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.csv,text/csv" multiple className="hidden" disabled={busy}
          onChange={e => onFiles(e.target.files)} />
      </label>
      {err && <p className="text-sm text-bad mt-2">{err}</p>}

      {rows.length > 0 && (
        <>
          <div className="overflow-x-auto border border-line-soft rounded mt-4">
            <table className="w-full">
              <thead className="bg-surface-alt"><tr>
                <th className="text-left text-xs font-medium text-ink-soft px-2 py-2"></th>
                <th className="text-left text-xs font-medium text-ink-soft px-3 py-2">File</th>
                <th className="text-left text-xs font-medium text-ink-soft px-3 py-2">Parsed PO</th>
                <th className="text-left text-xs font-medium text-ink-soft px-3 py-2">Match</th>
                <th className="text-left text-xs font-medium text-ink-soft px-3 py-2">PO / Client</th>
                <th className="text-left text-xs font-medium text-ink-soft px-3 py-2">Result</th>
              </tr></thead>
              <tbody>
                {rows.map((r, i) => {
                  const uk = r.fileHash || `up-${i}`
                  const lines = r.parsedLines ?? []
                  const disp = new Map((r.dispatched ?? []).map(d => [d.clientSku, d.dispatchedUnits]))
                  const totRecv = lines.reduce((a, l) => a + (Number(l.receivedQty) || 0), 0)
                  const zeroN = lines.filter(l => (Number(l.receivedQty) || 0) === 0).length
                  const notOnPoN = r.dispatched ? lines.filter(l => !disp.has(l.clientSku)).length : 0
                  const unknownSku = new Map((r.skuValidation?.unknown ?? []).map(u => [u.clientSku, u.suggestion]))
                  const unknownN = unknownSku.size
                  const flags = [zeroN && `${zeroN} zero-qty`, notOnPoN && `${notOnPoN} not on PO`, unknownN && `${unknownN} unrecognised SKU`].filter(Boolean).join(' · ')
                  return (
                  <Fragment key={uk}>
                  <tr className="border-t border-line-soft align-top">
                    <td className="px-2 py-2 text-sm">
                      {lines.length ? <button type="button" className="text-ink-soft hover:text-ink w-4" onClick={() => setOpenUpload(o => ({ ...o, [uk]: !o[uk] }))}>{openUpload[uk] ? '▾' : '▸'}</button> : <span className="text-ink-faint">·</span>}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.fileName ?? '—'}
                      {flags && <span className="block text-[11px] text-warn" title="Open to review">⚠ {flags}</span>}
                    </td>
                    <td className="px-3 py-2 text-sm">{r.parsedPoNumber ?? <span className="text-ink-faint">none</span>}</td>
                    <td className="px-3 py-2 text-sm">
                      <span className={`px-2 py-0.5 rounded text-xs ${badge[r.resolution]}`}>{r.resolution}</span>
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {(r.resolution === 'matched' || r.resolution === 'ambiguous') && editingMatch[uk]
                        ? <div className="flex flex-col gap-1">
                            <div className="flex gap-1">
                              <input className="border rounded px-1 py-0.5 text-sm w-28" placeholder="PO number" value={r.poNumber} onChange={e => edit(i, { poNumber: e.target.value })} />
                              <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={r.clientGstin} onChange={e => edit(i, { clientGstin: e.target.value })} />
                            </div>
                            <button type="button" className="text-[11px] text-ink-faint hover:text-ink-soft self-start"
                              onClick={() => {
                                setEditingMatch(m => ({ ...m, [uk]: false }))
                                edit(i, { poNumber: r.matchedPo?.poNumber ?? r.candidatePos?.[0]?.poNumber ?? r.poNumber, clientGstin: r.matchedPo?.clientGstin ?? r.candidatePos?.[0]?.clientGstin ?? r.clientGstin })
                              }}>cancel</button>
                          </div>
                        : r.resolution === 'matched'
                          ? <span>{r.poNumber} · <span className="text-ink-soft" title={r.matchedPo?.clientShortName ? (r.matchedPo?.clientName ?? undefined) : undefined}>{r.matchedPo?.clientShortName ?? r.matchedPo?.clientName ?? r.clientGstin}</span>
                              {r.committed !== 'ok' && <button type="button" className="ml-1 text-[11px] text-accent hover:underline" title="System matched this PO off the document — correct it if that's wrong" onClick={() => setEditingMatch(m => ({ ...m, [uk]: true }))}>change</button>}
                            </span>
                        : r.resolution === 'duplicate'
                          ? <span>{r.poNumber} · <span className="text-ink-soft" title={r.matchedPo?.clientShortName ? (r.matchedPo?.clientName ?? undefined) : undefined}>{r.matchedPo?.clientShortName ?? r.matchedPo?.clientName ?? r.clientGstin}</span></span>
                        : r.resolution === 'ambiguous'
                          ? <div className="flex flex-col gap-1">
                              <select className="border rounded px-1 py-0.5 text-sm" value={r.clientGstin}
                                onChange={e => { const c = r.candidatePos?.find(x => x.clientGstin === e.target.value); edit(i, { clientGstin: e.target.value, poNumber: c?.poNumber ?? r.poNumber }) }}>
                                {(r.candidatePos ?? []).map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.poNumber} · {c.clientShortName ?? c.clientName ?? c.clientGstin}</option>)}
                              </select>
                              <button type="button" className="text-[11px] text-accent hover:underline self-start" onClick={() => setEditingMatch(m => ({ ...m, [uk]: true }))}>none of these — type a PO</button>
                            </div>
                          : <div className="flex gap-1">
                              <input className="border rounded px-1 py-0.5 text-sm w-28" placeholder="PO number" value={r.poNumber} onChange={e => edit(i, { poNumber: e.target.value })} />
                              <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={r.clientGstin} onChange={e => edit(i, { clientGstin: e.target.value })} />
                            </div>}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      <div className="flex items-center gap-2">
                        {r.committed === 'ok'
                          ? <>
                              <span className="text-good">✓ committed</span>
                              {r.receiptId && <button type="button" className="text-xs text-accent hover:underline" onClick={() => undoRowCommit(i)}>Undo</button>}
                            </>
                          : r.committed === 'billing'
                            ? <span className="text-good" title="Not attached to any PO — enter the PO in MFlow to reconcile it">✓ counted on B2B Billing</span>
                          : r.committed === 'duplicate_content'
                            ? <span className="text-warn">looks like a duplicate · <button type="button" className="underline hover:no-underline" disabled={busy} onClick={() => confirmDuplicate(r.fileHash)}>add anyway</button></span>
                          : r.committed ? <span className="text-bad">{friendlyGrnError(r.committed)}</span>
                          : r.resolution === 'duplicate' ? <span className="text-ink-faint">already uploaded</span>
                          : r.error === 'debit_note_not_grn' ? <span className="text-bad">this is a debit note, not a GRN — upload it on Credit Notes</span>
                          : r.error ? <span className="text-bad">{r.error}</span>
                          : <span className="text-ink-faint">ready</span>}
                        {r.resolution === 'no_po' && !done(r) && !r.error && (
                          <button type="button" className="text-xs text-accent hover:underline whitespace-nowrap" disabled={busy}
                            title="The PO was never entered in MFlow. Count this GRN on B2B Billing without attaching it to a PO."
                            onClick={() => fileBillingOnly(i)}>PO not in MFlow — bill only</button>
                        )}
                        {!done(r) && (
                          <button type="button" className="text-xs text-ink-faint hover:text-bad" title="Remove this file from the list — wrong file, or you've decided not to file it"
                            onClick={() => removeRow(i)}>✕</button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {openUpload[uk] && lines.length > 0 && (
                    <tr className="border-t border-line-soft bg-surface-alt/60">
                      <td></td>
                      <td colSpan={5} className="px-3 py-2">
                        <p className="text-[11px] text-ink-soft mb-1">
                          Parsed off the document{r.parsedClient?.name ? ` · client: ${r.parsedClient.name}` : ''} · total received {totRecv}
                          {r.dispatched ? ' · “Shipped” = units we dispatched on this PO (cross-check the parse).' : ''}
                        </p>
                        <table className="w-full">
                          <thead><tr>
                            <th className="text-left text-[11px] font-medium text-ink-faint px-2 py-1">SKU</th>
                            <th className="text-right text-[11px] font-medium text-ink-faint px-2 py-1">Received</th>
                            <th className="text-right text-[11px] font-medium text-ink-faint px-2 py-1">Damaged</th>
                            <th className="text-right text-[11px] font-medium text-ink-faint px-2 py-1">Rejected</th>
                            {r.dispatched && <th className="text-right text-[11px] font-medium text-ink-faint px-2 py-1">Shipped</th>}
                            {r.dispatched && <th className="text-left text-[11px] font-medium text-ink-faint px-2 py-1">Note</th>}
                          </tr></thead>
                          <tbody>
                            {lines.map((l, li) => {
                              const rq = Number(l.receivedQty) || 0
                              const shipped = disp.get(l.clientSku)
                              const onPo = disp.has(l.clientSku)
                              const note = r.dispatched ? (!onPo ? 'not on this PO' : shipped != null && rq !== shipped ? `${rq > shipped ? '+' : ''}${rq - shipped} vs shipped` : 'matches') : ''
                              return (
                                <tr key={li} className="border-t border-line-soft">
                                  <td className="px-2 py-1 text-sm">
                                    {unknownSku.has(l.clientSku)
                                      ? <span className="text-warn font-medium" title="Not a known SKU for this client — likely mis-read from the document">
                                          ⚠ {l.clientSku}{unknownSku.get(l.clientSku) ? <span className="text-ink-soft font-normal"> · did you mean {unknownSku.get(l.clientSku)}?</span> : null}
                                        </span>
                                      : l.clientSku}
                                  </td>
                                  <td className={`px-2 py-1 text-sm text-right ${rq === 0 ? 'text-warn font-medium' : ''}`}>{rq}</td>
                                  <td className="px-2 py-1 text-sm text-right text-ink-soft">{l.damagedQty ?? '—'}</td>
                                  <td className="px-2 py-1 text-sm text-right text-ink-soft">{l.rejectedQty ?? '—'}</td>
                                  {r.dispatched && <td className="px-2 py-1 text-sm text-right text-ink-soft">{shipped ?? '—'}</td>}
                                  {r.dispatched && <td className={`px-2 py-1 text-xs ${!onPo ? 'text-warn' : note === 'matches' ? 'text-good' : 'text-ink-soft'}`}>{note}</td>}
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
          <button onClick={commitAll} disabled={busy || !rows.some(canCommit)}
            className="mt-3 px-4 py-2 rounded bg-accent text-white text-sm disabled:opacity-50">
            {busy ? 'Committing…' : `Commit ${rows.filter(canCommit).length} GRN(s)`}
          </button>
        </>
      )}
    </div>
  )
}
