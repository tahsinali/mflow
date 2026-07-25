import { useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

// The config table Vedika fills: acceptance limits per product/material per parameter.
//
// MFlow ships NO default numbers. A new subject is seeded by COPYING an already-reviewed one of the
// same kind, so every default traces back to a value a human typed. Copied rows land "needs review"
// and are NOT applied to inspections until saved individually — which is also why there is
// deliberately no "accept all" button.

interface Param { key: string; label: string; unit: string; stages: string[] }
interface SpecRow {
  parameter: string; min?: number | null; max?: number | null
  needsReview?: boolean; copiedFromLabel?: string; updatedByName?: string; updatedAt?: string
}
interface Subject { ref: string; label: string; stage: 'grain_inspection' | 'intermediate_goods'; subjectType: 'raw_material' | 'product' }

const fmtDate = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : ''

export default function QualitySpecsPage() {
  const [params, setParams] = useState<Param[]>([])
  const [subjects, setSubjects] = useState<Subject[]>([])
  const [subjectRef, setSubjectRef] = useState('')
  const [specs, setSpecs] = useState<Record<string, SpecRow>>({})
  const [draft, setDraft] = useState<Record<string, { min: string; max: string }>>({})
  const [copyFrom, setCopyFrom] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const subject = subjects.find(s => s.ref === subjectRef) ?? null

  useEffect(() => {
    apiGet<{ parameters: Param[] }>('/quality/parameters').then(r => setParams(r.parameters)).catch(() => {})
    Promise.all([
      apiGet<any[]>('/product-config').catch(() => []),
      apiGet<{ items: { _id: string; name: string; category: string }[] }>('/raw-materials?category=grain').catch(() => ({ items: [] })),
    ]).then(([configs, raws]) => {
      // Two disjoint kinds of subject: grains (grain_inspection, ~14 checks) and flour products
      // (intermediate_goods, 3 checks). They live in one <select> but under separate <optgroup>s so a
      // 3-row product sheet never reads as an incomplete grain sheet. Labels carry no "— grain/product"
      // suffix — the optgroup already says which is which. Each group sorted for scanning.
      const grains: Subject[] = (raws.items ?? []).map(m => ({
        ref: String(m._id), label: m.name,
        stage: 'grain_inspection' as const, subjectType: 'raw_material' as const,
      })).sort((a, b) => a.label.localeCompare(b.label))
      const products: Subject[] = (Array.isArray(configs) ? configs : []).map((c: any) => ({
        ref: String(c.productKey), label: String(c.productKey),
        stage: 'intermediate_goods' as const, subjectType: 'product' as const,
      })).sort((a, b) => a.label.localeCompare(b.label))
      const list: Subject[] = [...grains, ...products]
      setSubjects(list)
      if (list.length) setSubjectRef(list[0].ref)
    })
  }, [])

  const load = async (s: Subject) => {
    const r = await apiGet<{ specs: SpecRow[] }>(
      `/quality/specs?stage=${s.stage}&subjectRef=${encodeURIComponent(s.ref)}`)
    const byParam: Record<string, SpecRow> = Object.fromEntries((r.specs ?? []).map(x => [x.parameter, x]))
    setSpecs(byParam)
    setDraft(Object.fromEntries(Object.entries(byParam).map(([k, v]) => [k, {
      min: v.min == null ? '' : String(v.min), max: v.max == null ? '' : String(v.max),
    }])))
  }
  useEffect(() => { if (subject) { setMsg(null); setErr(null); load(subject).catch(() => setErr("Couldn't load limits.")) } },
    [subjectRef]) // eslint-disable-line react-hooks/exhaustive-deps

  // Only subjects of the SAME kind are copy sources — grain and product parameter sets are disjoint.
  const copySources = useMemo(
    () => subjects.filter(s => subject && s.subjectType === subject.subjectType && s.ref !== subject.ref),
    [subjects, subject])

  const rows = useMemo(
    () => (subject ? params.filter(p => p.stages.includes(subject.stage)) : []),
    [params, subject])

  // Check counts per stage — shown in the optgroup labels so the 14-vs-3 split reads as intentional.
  const grainParamCount = useMemo(() => params.filter(p => p.stages.includes('grain_inspection')).length, [params])
  const intParamCount = useMemo(() => params.filter(p => p.stages.includes('intermediate_goods')).length, [params])
  const grainSubjects = useMemo(() => subjects.filter(s => s.subjectType === 'raw_material'), [subjects])
  const productSubjects = useMemo(() => subjects.filter(s => s.subjectType === 'product'), [subjects])

  const needsReviewCount = rows.filter(p => specs[p.key]?.needsReview).length

  const setField = (key: string, which: 'min' | 'max', val: string) =>
    setDraft(prev => ({ ...prev, [key]: { ...(prev[key] ?? { min: '', max: '' }), [which]: val } }))

  const save = async (p: Param) => {
    if (!subject) return
    const d = draft[p.key] ?? { min: '', max: '' }
    if (d.min === '' && d.max === '') { setErr(`${p.label}: set a minimum, a maximum, or both.`); return }
    setBusy(true); setErr(null); setMsg(null)
    try {
      await apiPost('/quality/specs', {
        stage: subject.stage, subjectType: subject.subjectType, subjectRef: subject.ref,
        parameter: p.key, min: d.min === '' ? null : Number(d.min), max: d.max === '' ? null : Number(d.max),
      })
      setMsg(`${p.label} saved — now applied to inspections.`)
      await load(subject)
    } catch {
      setErr(`Couldn't save ${p.label}.`)
    } finally { setBusy(false) }
  }

  const doCopy = async () => {
    if (!subject || !copyFrom) return
    setBusy(true); setErr(null); setMsg(null)
    try {
      const from = subjects.find(s => s.ref === copyFrom)
      const r = await apiPost<{ copied: number; skipped: number }>('/quality/specs/copy', {
        stage: subject.stage, subjectType: subject.subjectType, subjectRef: subject.ref,
        fromSubjectRef: copyFrom, fromLabel: from?.label ?? copyFrom,
      })
      setMsg(`Copied ${r.copied} limit(s)${r.skipped ? `, left ${r.skipped} already set` : ''}. Review and save each — they are not applied yet.`)
      await load(subject)
    } catch {
      setErr('Nothing to copy — that product has no reviewed limits yet.')
    } finally { setBusy(false) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-3xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Quality Specs</h1>
        {needsReviewCount > 0 && (
          <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">
            {needsReviewCount} need review
          </span>
        )}
      </div>
      <p className="text-xs text-gray-500">
        The limits an inspection is judged against. A limit applies only once you save it — copied
        values sit unreviewed and are ignored until then.
      </p>

      {err && <p className="text-xs text-red-600">{err}</p>}
      {msg && <p className="text-xs text-green-700">{msg}</p>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <label className="block text-xs text-gray-600">Grain / product
          <select value={subjectRef} onChange={e => setSubjectRef(e.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm bg-white">
            {grainSubjects.length > 0 && (
              <optgroup label={`Grains — inward inspection${grainParamCount ? ` · ${grainParamCount} checks` : ''}`}>
                {grainSubjects.map(s => <option key={s.ref} value={s.ref}>{s.label}</option>)}
              </optgroup>
            )}
            {productSubjects.length > 0 && (
              <optgroup label={`Products — intermediate goods${intParamCount ? ` · ${intParamCount} checks` : ''}`}>
                {productSubjects.map(s => <option key={s.ref} value={s.ref}>{s.label}</option>)}
              </optgroup>
            )}
          </select>
        </label>
        {subject && (
          <p className="text-[11px] text-gray-500 -mt-1">
            {subject.subjectType === 'raw_material'
              ? `Grain inward inspection — ${grainParamCount} checks.`
              : `Flour intermediate-goods check — ${intParamCount} checks (moisture, ash, gluten).`}
          </p>
        )}

        {!!copySources.length && (
          <div className="flex items-end gap-2">
            <label className="flex-1 block text-xs text-gray-600">Copy limits from
              <select value={copyFrom} onChange={e => setCopyFrom(e.target.value)}
                className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm bg-white">
                <option value="">Choose a reviewed product…</option>
                {copySources.map(s => <option key={s.ref} value={s.ref}>{s.label}</option>)}
              </select>
            </label>
            <button onClick={doCopy} disabled={!copyFrom || busy}
              className="border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 disabled:opacity-40">Copy</button>
          </div>
        )}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[10px] uppercase tracking-wide text-gray-500">
              <th className="text-left pb-2">Parameter</th>
              <th className="text-left pb-2 w-20">Min</th>
              <th className="text-left pb-2 w-20">Max</th>
              <th className="text-left pb-2 w-14">Unit</th>
              <th className="text-left pb-2">Source</th>
              <th className="pb-2 w-16"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map(p => {
              const row = specs[p.key]
              const d = draft[p.key] ?? { min: '', max: '' }
              const unset = !row
              return (
                <tr key={p.key} className="border-t border-gray-100">
                  <td className="py-2 pr-2 text-gray-800">{p.label}</td>
                  {(['min', 'max'] as const).map(w => (
                    <td key={w} className="py-2 pr-2">
                      <input type="number" step="any" value={d[w]} onChange={e => setField(p.key, w, e.target.value)}
                        className="w-full border border-gray-200 rounded px-1.5 py-1 text-sm" />
                    </td>
                  ))}
                  <td className="py-2 pr-2 text-[11px] text-gray-500">{p.unit}</td>
                  <td className="py-2 pr-2 text-[11px] text-gray-500">
                    {row?.needsReview
                      ? <span className="text-amber-700">copied · {row.copiedFromLabel || 'another product'}</span>
                      : unset ? <span className="text-gray-400">not set</span>
                        : <>{row.updatedByName || '—'} · {fmtDate(row.updatedAt)}</>}
                  </td>
                  <td className="py-2 text-right">
                    <button onClick={() => save(p)} disabled={busy}
                      className={`text-xs font-medium ${row?.needsReview ? 'text-amber-700' : 'text-blue-600'} disabled:opacity-40`}>
                      {row?.needsReview ? 'Review' : 'Save'}
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {needsReviewCount > 0 && (
          <div className="mt-3 rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-2 text-xs text-amber-800">
            {needsReviewCount === 1
              ? <>1 limit was copied and is <b>not applied</b> to inspections. Check it against your
                spec sheet and save it — that parameter currently reads as “no spec”.</>
              : <>{needsReviewCount} limits were copied and are <b>not applied</b> to inspections. Check
                each against your spec sheet and save it — those parameters currently read as “no spec”.</>}
          </div>
        )}
      </div>
    </div>
  )
}
