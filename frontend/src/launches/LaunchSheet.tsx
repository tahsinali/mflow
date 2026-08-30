import { useState } from 'react'
import { Link } from 'react-router-dom'
import { createLaunch, updateLaunch, goLive, addItem, type DirectoryUser } from './launchApi'
import type { Launch, LaunchStage, MissingRow } from './types'

const EXTERNAL = '__external__'
const asDateInput = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '')

// apiPost throws with the raw response body as its message; the go-live 409 carries the missing rows.
function parseError(e: unknown): { error?: string; missing?: MissingRow[] } {
  try { return JSON.parse((e as Error).message) } catch { return {} }
}

export default function LaunchSheet({ launch, stages, directory, onClose, onSaved }: {
  launch?: Launch
  stages: { stage: LaunchStage; label: string }[]
  directory: DirectoryUser[]
  onClose: () => void
  onSaved: (l: Launch) => void
}) {
  const editing = !!launch
  const [name, setName] = useState(launch?.name ?? '')
  const [targetChannel, setTargetChannel] = useState(launch?.targetChannel ?? '')
  const [ownerMode, setOwnerMode] = useState(launch?.ownerUid ? launch.ownerUid : launch?.ownerName ? EXTERNAL : '')
  const [externalName, setExternalName] = useState(launch?.ownerUid ? '' : launch?.ownerName ?? '')
  const [targetLaunchDate, setTargetLaunchDate] = useState(asDateInput(launch?.targetLaunchDate))
  const [clientSku, setClientSku] = useState(launch?.clientSku ?? '')
  const [grainVariety, setGrainVariety] = useState(launch?.grainVariety ?? '')
  const [status, setStatus] = useState(launch?.status ?? 'active')
  const [statusNote, setStatusNote] = useState(launch?.statusNote ?? '')

  const [newStage, setNewStage] = useState<LaunchStage>('packaging')
  const [newTitle, setNewTitle] = useState('')

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Set when go-live 409s: the config rows this product still needs, each with a link to the page
  // that creates it. Forcing past this is allowed but recorded.
  const [missing, setMissing] = useState<MissingRow[] | null>(null)
  const [forceReason, setForceReason] = useState('')

  const owner = () => {
    const external = ownerMode === EXTERNAL
    return {
      ownerUid: external ? '' : ownerMode,
      ownerName: external ? externalName.trim() : (directory.find(u => u.uid === ownerMode)?.name ?? ''),
    }
  }

  async function save() {
    if (!name.trim()) return
    setBusy(true); setError('')
    const body = {
      name: name.trim(), targetChannel: targetChannel.trim(), ...owner(),
      targetLaunchDate: targetLaunchDate || null,
      clientSku: clientSku.trim() || null,
      grainVariety: grainVariety.trim() || null,
    }
    try {
      // 'live' is never set here — that transition verifies the config rows first (Mark live, below).
      const saved = editing
        ? await updateLaunch(launch!._id, { ...body, status: status === 'live' ? undefined : status, statusNote })
        : await createLaunch(body)
      onSaved(saved); onClose()
    } catch { setError('Could not save this launch.') } finally { setBusy(false) }
  }

  async function add() {
    if (!editing || !newTitle.trim()) return
    setBusy(true); setError('')
    try {
      const r = await addItem(launch!._id, { stage: newStage, title: newTitle.trim() })
      setNewTitle(''); onSaved(r.launch)
    } catch { setError('Could not add that item.') } finally { setBusy(false) }
  }

  async function markLive(force: boolean) {
    setBusy(true); setError(''); 
    try {
      const saved = await goLive(launch!._id, force ? { force: true, reason: forceReason.trim() } : {})
      onSaved(saved); onClose()
    } catch (e) {
      const body = parseError(e)
      if (body.error === 'config_incomplete') setMissing(body.missing ?? [])
      else if (body.error === 'sku_not_linked') setError('Link the client SKU above (and save) before marking this launch live.')
      else if (body.error === 'already_live') setError('This launch is already live.')
      else setError('Could not mark this launch live.')
    } finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 sm:items-center" onClick={onClose}>
      <div className="max-h-[90vh] w-full overflow-y-auto rounded-t-2xl bg-surface-solid sm:max-w-md sm:rounded-2xl"
        onClick={e => e.stopPropagation()}>
        <div className="sticky top-0 flex items-center justify-between border-b border-line bg-surface-solid px-4 py-3">
          <span className="font-display text-sm font-semibold text-ink">{editing ? 'Edit launch' : 'New launch'}</span>
          <button className="text-lg leading-none text-ink-faint" onClick={onClose}>×</button>
        </div>

        <div className="space-y-3 p-3">
          <div className="space-y-3 rounded-xl border border-line bg-surface p-3">
            <div>
              <label className="text-[11px] font-semibold text-ink-soft">Product *</label>
              <input className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                placeholder="Ragi Pancake Mix 250g" value={name} onChange={e => setName(e.target.value)} />
            </div>
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="text-[11px] font-semibold text-ink-soft">Channel</label>
                <input className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="FirstClub" value={targetChannel} onChange={e => setTargetChannel(e.target.value)} />
              </div>
              <div className="flex-1">
                <label className="text-[11px] font-semibold text-ink-soft">Target date</label>
                <input type="date" className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  value={targetLaunchDate} onChange={e => setTargetLaunchDate(e.target.value)} />
              </div>
            </div>
            <div>
              <label className="text-[11px] font-semibold text-ink-soft">Owner (DRI)</label>
              <select className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                value={ownerMode} onChange={e => setOwnerMode(e.target.value)}>
                <option value="">Unassigned</option>
                {directory.map(u => <option key={u.uid} value={u.uid}>{u.name}</option>)}
                <option value={EXTERNAL}>External</option>
              </select>
              {ownerMode === EXTERNAL && (
                <input className="mt-1.5 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="Zara (ext)" value={externalName} onChange={e => setExternalName(e.target.value)} />
              )}
            </div>
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="text-[11px] font-semibold text-ink-soft">Client SKU</label>
                <input className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="set once issued" value={clientSku} onChange={e => setClientSku(e.target.value)} />
              </div>
              <div className="flex-1">
                <label className="text-[11px] font-semibold text-ink-soft">Grain variety</label>
                <input className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="ragi" value={grainVariety} onChange={e => setGrainVariety(e.target.value)} />
              </div>
            </div>
            {editing && launch!.status !== 'live' && (
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className="text-[11px] font-semibold text-ink-soft">Status</label>
                  <select className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                    value={status} onChange={e => setStatus(e.target.value as typeof status)}>
                    <option value="active">Active</option>
                    <option value="parked">Parked</option>
                    <option value="killed">Killed</option>
                  </select>
                </div>
                <div className="flex-[2]">
                  <label className="text-[11px] font-semibold text-ink-soft">Note</label>
                  <input className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                    placeholder="buyer paused until Q3" value={statusNote} onChange={e => setStatusNote(e.target.value)} />
                </div>
              </div>
            )}
          </div>

          {editing && (
            <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
              <label className="text-[11px] font-semibold text-ink-soft">Add an item</label>
              <div className="flex gap-2">
                <select className="w-2/5 rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  value={newStage} onChange={e => setNewStage(e.target.value as LaunchStage)}>
                  {stages.map(s => <option key={s.stage} value={s.stage}>{s.label}</option>)}
                </select>
                <input className="flex-1 rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="Artwork brief" value={newTitle} onChange={e => setNewTitle(e.target.value)} />
                <button disabled={busy || !newTitle.trim()} onClick={add}
                  className="rounded-full border border-line px-3 text-xs font-bold text-ink-soft disabled:opacity-40">Add</button>
              </div>
            </div>
          )}

          {editing && launch!.status !== 'live' && (
            <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
              <p className="text-[11px] font-semibold text-ink-soft">Go live</p>
              <p className="text-[11px] text-ink-faint">
                Checks that the config rows this product needs actually exist before it reaches the floor.
              </p>
              {missing && (
                <div className="space-y-1.5 rounded-lg border border-bad bg-bad-soft p-2">
                  <p className="text-[11px] font-extrabold text-bad">Still missing:</p>
                  {missing.map(m => (
                    <div key={m.row} className="flex items-start justify-between gap-2 text-[11px] text-ink">
                      <span>{m.label}</span>
                      <Link to={m.link} className="flex-none font-bold text-accent hover:underline">fix →</Link>
                    </div>
                  ))}
                  <input className="mt-1 w-full rounded border border-line bg-surface-solid p-1.5 text-[11px] text-ink"
                    placeholder="Reason for going live anyway (recorded)" value={forceReason}
                    onChange={e => setForceReason(e.target.value)} />
                  <button disabled={busy} onClick={() => markLive(true)}
                    className="w-full rounded-full border border-bad py-1.5 text-xs font-bold text-bad disabled:opacity-40">
                    Go live anyway
                  </button>
                </div>
              )}
              {!missing && (
                <button disabled={busy} onClick={() => markLive(false)}
                  className="w-full rounded-full border border-line py-1.5 text-xs font-bold text-ink-soft hover:border-accent hover:text-ink disabled:opacity-40">
                  Mark live
                </button>
              )}
            </div>
          )}

          {launch?.goLiveOverride && (
            <p className="rounded-xl border border-warn bg-warn-soft p-2 text-[11px] font-semibold text-warn">
              Went live with {launch.goLiveOverride.missing.join(', ')} missing
              {launch.goLiveOverride.reason ? ` — ${launch.goLiveOverride.reason}` : ''}
            </p>
          )}

          {error && <p className="text-xs font-semibold text-bad">{error}</p>}

          <button disabled={busy || !name.trim()} onClick={save}
            className="w-full rounded-full bg-linear-to-r from-accent to-accent-2 py-2 text-sm font-bold text-white disabled:opacity-40">
            {busy ? 'Saving…' : editing ? 'Save launch' : 'Create launch'}
          </button>
          <button onClick={onClose} className="w-full py-1.5 text-sm text-ink-soft">Cancel</button>
        </div>
      </div>
    </div>
  )
}
