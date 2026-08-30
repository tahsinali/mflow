import { useState } from 'react'
import { createLaunch, updateLaunch, addItem, type DirectoryUser } from './launchApi'
import type { Launch, LaunchStage, LaunchStatus } from './types'

const EXTERNAL = '__external__'
const asDateInput = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '')

const NEW_CATEGORY = '__new__'

export default function LaunchSheet({ launch, stages, directory, categories, onClose, onSaved }: {
  launch?: Launch
  stages: { stage: LaunchStage; label: string }[]
  directory: DirectoryUser[]
  /** Product categories already in use — the dropdown's options. "+ Add New Category" coins one. */
  categories: string[]
  onClose: () => void
  onSaved: (l: Launch) => void
}) {
  const editing = !!launch
  const [name, setName] = useState(launch?.name ?? '')
  const [targetChannel, setTargetChannel] = useState(launch?.targetChannel ?? '')
  const [category, setCategory] = useState(launch?.category ?? '')
  const [newCategory, setNewCategory] = useState('')
  const [coining, setCoining] = useState(false)
  const [ownerMode, setOwnerMode] = useState(launch?.ownerUid ? launch.ownerUid : launch?.ownerName ? EXTERNAL : '')
  const [externalName, setExternalName] = useState(launch?.ownerUid ? '' : launch?.ownerName ?? '')
  const [targetLaunchDate, setTargetLaunchDate] = useState(asDateInput(launch?.targetLaunchDate))
  const [status, setStatus] = useState<LaunchStatus>(launch?.status ?? 'active')
  const [statusNote, setStatusNote] = useState(launch?.statusNote ?? '')

  const [newStage, setNewStage] = useState<LaunchStage>('packaging')
  const [newTitle, setNewTitle] = useState('')

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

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
      category: (coining ? newCategory : category).trim(),
      targetLaunchDate: targetLaunchDate || null,
    }
    try {
      const saved = editing
        ? await updateLaunch(launch!._id, { ...body, status, statusNote })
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
            <div>
              <label className="text-[11px] font-semibold text-ink-soft">Product category</label>
              <select className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                value={coining ? NEW_CATEGORY : category}
                onChange={e => {
                  if (e.target.value === NEW_CATEGORY) { setCoining(true); return }
                  setCoining(false); setCategory(e.target.value)
                }}>
                <option value="">Uncategorised</option>
                {/* An existing launch's category may predate this list if it was later renamed away. */}
                {category && !categories.includes(category) && <option value={category}>{category}</option>}
                {categories.map(c => <option key={c} value={c}>{c}</option>)}
                <option value={NEW_CATEGORY}>+ Add New Category</option>
              </select>
              {coining && (
                <input autoFocus className="mt-1.5 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="flour · mix · snack" value={newCategory}
                  onChange={e => setNewCategory(e.target.value)} />
              )}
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
            {editing && (
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className="text-[11px] font-semibold text-ink-soft">Status</label>
                  <select className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                    value={status} onChange={e => setStatus(e.target.value as LaunchStatus)}>
                    <option value="active">Active</option>
                    <option value="live">Live</option>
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
