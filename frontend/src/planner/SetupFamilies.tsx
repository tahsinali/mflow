import { Fragment, useMemo, useState } from 'react'
import { usePersisted } from './persist'
import { apiDelete, apiPost, apiPut } from '../api/client'
import { FILLING_LABEL, OPTIONAL_STEPS, STEP_LABEL, type Family, type Filling, type SetupResponse } from './types'
import { personName } from './view'
import NumberField from './NumberField'
import { btn, btnPrimary, eyebrow, field } from './ui'

type Run = (fn: () => Promise<unknown>) => Promise<boolean>
type Draft = Omit<Family, 'id'> & { id?: string }
const blank = (): Draft => ({ name: '', teamId: null, steps: [], filling: 'hand', buyers: { raw: null, pack: null }, sort: 0, fillAhead: null,
  rates: { stickering: 500, batch_coding: 800, grinding: 200, mixing: 200, making: 20, hand_filling: 120 } })
const AHEAD_LABEL = (n: number | null | undefined) => n == null ? 'any open order' : n === 0 ? 'due today only' : n === 1 ? 'due today + tomorrow' : `due today + ${n} days`
const RATE_LABEL: [keyof Family['rates'], string][] = [
  ['stickering', 'Stickering, packs/h'], ['batch_coding', 'Batch-coding, packs/h'], ['grinding', 'Grinding, kg/h'], ['mixing', 'Mixing, kg/h'], ['making', 'Making, kg/h'], ['hand_filling', 'Filling by hand, pouches/h'],
]

// Families: products planned together — one team, the same steps, filled the same way, at the same speeds —
// and which products belong to each. A product's rolls version follows it automatically.
export default function SetupFamilies({ data, run, onMachines }: { data: SetupResponse; run: Run; onMachines: () => void }) {
  const names = useMemo(() => new Map(data.people.map(p => [p.userId, p.name])), [data.people])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [q, setQ] = usePersisted('familySearch', '')
  const save = async () => {
    if (!draft) return
    const body = { name: draft.name, teamId: draft.teamId, steps: draft.steps, filling: draft.filling, rates: draft.rates, buyers: draft.buyers, sort: draft.sort, fillAhead: draft.fillAhead ?? null }
    if (await run(() => (draft.id ? apiPut(`/planner/families/${draft.id}`, body) : apiPost('/planner/families', body)))) setDraft(null)
  }
  const move = async (i: number, by: -1 | 1) => {
    const ids = data.families.map(f => f.id)
    ;[ids[i], ids[i + by]] = [ids[i + by], ids[i]]
    await run(() => apiPost('/planner/families/order', { ids }))
  }
  const remove = async (f: Family) => {
    if (window.confirm(`Remove ${f.name}? Its products keep their plan but leave the family, and its rhythm slots are removed.`)) await run(() => apiDelete(`/planner/families/${f.id}`))
  }
  const products = data.products.filter(p => !p.ourSku.endsWith('~roll') && (!q || p.displayName.toLowerCase().includes(q.toLowerCase())))
  const teamName = (id: string | null) => data.teams.find(t => t.id === id)?.name ?? 'no team'
  const buyerSelect = (k: 'raw' | 'pack') => (
    <select className={field} value={draft!.buyers[k] ?? ''} onChange={e => setDraft({ ...draft!, buyers: { ...draft!.buyers, [k]: e.target.value || null } })}>
      <option value="">Nobody</option>
      {data.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}
      {data.guests.map(g => <option key={g} value={g}>{personName(g, names)} (not in MFlow)</option>)}
    </select>
  )
  // The family form: under the family being edited (Tahsin 2026-10-18), or at the bottom for a new one.
  const editor = draft && (
        <form className="flex flex-col gap-3 rounded-2xl border border-accent bg-surface-solid p-3.5" onSubmit={e => { e.preventDefault(); void save() }}>
          <h3 className="font-display text-base font-bold">{draft.id ? 'Edit family' : 'New family'}</h3>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Name<input className={field} value={draft.name} maxLength={40} placeholder="e.g. Breakfast" onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Team
              <select className={field} value={draft.teamId ?? ''} onChange={e => setDraft({ ...draft, teamId: e.target.value || null })}>
                <option value="">No team</option>{data.teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Filled
              <select className={field} value={draft.filling} onChange={e => setDraft({ ...draft, filling: e.target.value as Filling })}>
                {(['hand', 'ffs', 'small'] as Filling[]).map(f => <option key={f} value={f}>{f === 'hand' ? 'By hand' : f === 'ffs' ? 'On the FFS' : 'On the small machine (rest by hand)'}</option>)}
              </select>
            </label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Raw material ordered by{buyerSelect('raw')}</label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Packing material ordered by{buyerSelect('pack')}</label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Each fill packs orders
              <select className={field} value={draft.fillAhead ?? ''} onChange={e => setDraft({ ...draft, fillAhead: e.target.value === '' ? null : Number(e.target.value) })}>
                {[null, 0, 1, 2, 3].map(n => <option key={String(n)} value={n ?? ''}>{AHEAD_LABEL(n)}{n == null ? ' (as far as the hours go) · dispatched the day filled' : ' · dispatched on the due date'}</option>)}
              </select>
            </label>
          </div>
          <div className="flex flex-col gap-1.5"><span className={eyebrow}>Steps before filling</span>
            <div className="flex flex-wrap gap-1.5">
              {OPTIONAL_STEPS.map(s => {
                const on = draft.steps.includes(s)
                return (
                  <label key={s} className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-bold ${on ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line text-ink-soft'}`}>
                    <input type="checkbox" className="accent-accent" checked={on} onChange={e => setDraft({ ...draft, steps: e.target.checked ? [...draft.steps, s] : draft.steps.filter(x => x !== s) })} /> {STEP_LABEL[s]}
                  </label>
                )
              })}
            </div>
            <span className="text-[11px] text-ink-faint">Stickering and batch-coding are done on empty pouches, so products packed from rolls skip them.</span>
          </div>
          <div className="flex flex-col gap-1.5"><span className={eyebrow}>Speeds</span>
            {draft.filling !== 'hand' && (() => {
              const g = (n: number) => (n >= 1000 ? `${n / 1000} kg` : `${n} g`)
              const speeds = draft.filling === 'ffs'
                ? data.settings.ffs.rates.map(r => `${g(r.packSizeGrams)}: ${r.roll ?? '—'} from film / ${r.pouch ?? '—'} pre-made`)
                : data.settings.small.rates.map(r => `${g(r.packSizeGrams)}: ${r.rate ?? '—'}`)
              return (
                <div className="rounded-xl border border-line bg-surface-alt px-3 py-2 text-xs">
                  <b>{draft.filling === 'ffs' ? 'FFS' : 'Small machine'} filling speed</b>, pouches per hour by pack size: {speeds.join(' · ') || 'not set'}
                  {draft.filling === 'small' ? ` · at most ${data.settings.small.dailyMax.toLocaleString('en-IN')} a day` : ''}.{' '}
                  It is one machine shared by every family that uses it, so it is set on{' '}
                  <button type="button" className="font-bold text-accent-ink underline" onClick={onMachines}>the Machines tab</button>.
                  {draft.filling === 'small' ? ' Filling by hand below is for what goes over the daily maximum.' : ' Filling by hand below is only used if you add a by-hand filling slot.'}
                </div>
              )
            })()}
            <span className="text-[11px] text-ink-faint">People, each:</span>
            <div className="flex flex-wrap gap-3">
              {RATE_LABEL.map(([k, l]) => (
                <label key={k} className="flex flex-col gap-1 text-xs font-bold text-ink-soft">{l}
                  <NumberField min={0.01} step={0.01} className={`${field} w-28`} value={draft.rates[k]} onValue={n => setDraft(d => d && ({ ...d, rates: { ...d.rates, [k]: n } }))} />
                </label>
              ))}
            </div>
          </div>
          <div className="flex gap-2">
            <button type="submit" className={btnPrimary} disabled={!draft.name.trim()}>{draft.id ? 'Save' : 'Add family'}</button>
            <button type="button" className={btn} onClick={() => setDraft(null)}>Cancel</button>
          </div>
        </form>
  )
  return (
    <div className="flex flex-col gap-3">
      {data.families.length > 1 && <p className="text-xs text-ink-faint">The order here is the order slots are listed in on each day of the rhythm (and the families’ colours). Use ↑ ↓ to move a family.</p>}
      {data.families.map((f, i) => (
        <Fragment key={f.id}>
        <div className={`flex flex-wrap items-start justify-between gap-2 rounded-2xl border bg-surface p-3.5 backdrop-blur-lg ${draft?.id === f.id ? 'border-accent' : 'border-line'}`}>
          <div className="min-w-0 text-sm">
            <h3 className="font-display text-base font-bold">{f.name}</h3>
            <p>{teamName(f.teamId)} · {FILLING_LABEL[f.filling]} · steps: {[...f.steps.map(s => STEP_LABEL[s]), 'Filling'].join(' → ')}</p>
            <p className="text-xs text-ink-soft">{(n => `${n} product${n === 1 ? '' : 's'}`)(data.products.filter(p => p.familyId === f.id && !p.ourSku.endsWith('~roll')).length)} · orders: raw by {f.buyers.raw ? personName(f.buyers.raw, names) : 'nobody'}, packing by {f.buyers.pack ? personName(f.buyers.pack, names) : 'nobody'}{f.fillAhead != null ? ` · fills orders ${AHEAD_LABEL(f.fillAhead)}, each dispatched on its due date` : ''}</p>
          </div>
          <div className="flex gap-2">
            <button type="button" className={`${btn} px-2.5`} aria-label={`Move ${f.name} up`} disabled={i === 0} onClick={() => void move(i, -1)}>↑</button>
            <button type="button" className={`${btn} px-2.5`} aria-label={`Move ${f.name} down`} disabled={i === data.families.length - 1} onClick={() => void move(i, 1)}>↓</button>
            <button type="button" className={btn} onClick={() => setDraft(draft?.id === f.id ? null : { ...f })}>{draft?.id === f.id ? 'Close' : 'Edit'}</button>
            <button type="button" className={`${btn} text-bad`} onClick={() => void remove(f)}>Remove</button>
          </div>
        </div>
        {draft?.id === f.id && editor}
        </Fragment>
      ))}
      {!draft && <button type="button" className={`${btn} self-start`} onClick={() => setDraft(blank())}>+ Add a family</button>}
      {draft && !draft.id && editor}
      <section className="rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-base font-bold">Products</h3>
          <input type="search" className={`${field} w-48`} placeholder="Find a product" aria-label="Find a product" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <p className="text-xs text-ink-faint">Products appear here once they have had an open order. For products filled on the FFS, choose how each client’s version is packed: pre-made pouches (semi-automatic) or from film (fully automatic).</p>
        <div className="mt-2 max-h-[60vh] overflow-y-auto">
          <table className="w-full text-sm">
            <tbody>
              {products.map(p => (
                <tr key={p.ourSku} className="border-t border-line-soft">
                  <td className="py-1.5 pr-2">
                    {p.displayName}
                    {data.families.find(f => f.id === p.familyId)?.filling === 'ffs' && p.packing.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        {p.packing.map(c => (
                          <label key={c.clientGstin} className="inline-flex items-center gap-1 rounded-lg border border-line px-1.5 py-0.5 text-[11px] text-ink-soft"
                            title="How this client's version is packed on the FFS. Same setting as 'Packed from rolls (FFS)' in SKU Catalog.">
                            {c.client}:
                            <select className="bg-transparent font-bold text-ink" aria-label={`How ${c.client}'s ${p.displayName} is packed`} value={c.onRolls ? 'film' : 'premade'}
                              onChange={e => void run(() => apiPut(`/planner/products/${encodeURIComponent(p.ourSku)}/packing`, { clientGstin: c.clientGstin, onRolls: e.target.value === 'film' }))}>
                              <option value="premade">pre-made pouches (semi)</option>
                              <option value="film">from film (auto)</option>
                            </select>
                          </label>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap pr-2 text-xs text-ink-faint">{p.packSizeGrams ? `${p.packSizeGrams >= 1000 ? `${p.packSizeGrams / 1000} kg` : `${p.packSizeGrams} g`}` : ''}</td>
                  <td className="py-1 text-right">
                    <select className={field} aria-label={`Family of ${p.displayName}`} value={p.familyId ?? ''}
                      onChange={e => void run(() => apiPut(`/planner/products/${encodeURIComponent(p.ourSku)}/family`, { familyId: e.target.value || null }))}>
                      <option value="">No family</option>{data.families.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
