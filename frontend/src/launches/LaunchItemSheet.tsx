import { useState } from 'react'
import { Link } from 'react-router-dom'
import { patchItem, removeItem, type DirectoryUser } from './launchApi'
import { isExternalLink, linkLabel } from './links'
import type { Launch, LaunchItem, ItemStatus } from './types'

const STATUSES: { key: ItemStatus; label: string }[] = [
  { key: 'open', label: 'Open' },
  { key: 'done', label: 'Done' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'na', label: 'n/a' },
]
const EXTERNAL = '__external__'
const asDateInput = (iso: string | null) => (iso ? iso.slice(0, 10) : '')

export default function LaunchItemSheet({ launch, item, directory, onClose, onSaved }: {
  launch: Launch
  item: LaunchItem
  directory: DirectoryUser[]
  onClose: () => void
  onSaved: (updated: Launch) => void
}) {
  const [status, setStatus] = useState<ItemStatus>(item.status)
  // ownerUid set → a real MFlow user. ownerName alone → an external owner (a lab, a designer):
  // marketing and lab work belongs here, but the nine seeded roles are all ops and no login should
  // be issued to someone who does not otherwise need one.
  const [ownerMode, setOwnerMode] = useState(item.ownerUid ? item.ownerUid : item.ownerName ? EXTERNAL : '')
  const [externalName, setExternalName] = useState(item.ownerUid ? '' : item.ownerName)
  const [dueDate, setDueDate] = useState(asDateInput(item.dueDate))
  const [notes, setNotes] = useState(item.notes)
  const [blockedReason, setBlockedReason] = useState(item.blockedReason)
  const [link, setLink] = useState(item.link ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    setBusy(true); setError('')
    try {
      const external = ownerMode === EXTERNAL
      const updated = await patchItem(launch._id, item.key, {
        status,
        ownerUid: external ? '' : ownerMode,
        ownerName: external ? externalName.trim() : (directory.find(u => u.uid === ownerMode)?.name ?? ''),
        dueDate: dueDate || null,
        notes,
        blockedReason: status === 'blocked' ? blockedReason : '',
        link: link.trim(),
      })
      onSaved(updated); onClose()
    } catch { setError('Could not save this item.') } finally { setBusy(false) }
  }

  async function remove() {
    setBusy(true); setError('')
    try { onSaved(await removeItem(launch._id, item.key)); onClose() }
    catch { setError('Could not remove this item.') } finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 sm:items-center" onClick={onClose}>
      <div className="max-h-[90vh] w-full overflow-y-auto rounded-t-2xl bg-surface-solid sm:max-w-md sm:rounded-2xl"
        onClick={e => e.stopPropagation()}>
        <div className="sticky top-0 flex items-start justify-between gap-3 border-b border-line bg-surface-solid px-4 py-3">
          <div>
            <p className="font-display text-sm font-semibold text-ink">{item.title}</p>
            <p className="mt-0.5 text-[11px] font-medium uppercase tracking-wide text-ink-faint">
              {launch.stages.find(s => s.stage === item.stage)?.label}
            </p>
          </div>
          <button className="text-lg leading-none text-ink-faint" onClick={onClose}>×</button>
        </div>

        <div className="space-y-3 p-3">
          <div className="space-y-3 rounded-xl border border-line bg-surface p-3">
            <div>
              <label className="text-[11px] font-semibold text-ink-soft">Status</label>
              <div className="mt-1 flex gap-1.5">
                {STATUSES.map(s => (
                  <button key={s.key} type="button" onClick={() => setStatus(s.key)}
                    className={`flex-1 rounded-full border px-2 py-1.5 text-xs font-bold ${
                      status === s.key ? 'border-transparent bg-linear-to-r from-accent to-accent-2 text-white' : 'border-line text-ink-soft'}`}>
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="text-[11px] font-semibold text-ink-soft">Owner</label>
              <select className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                value={ownerMode} onChange={e => setOwnerMode(e.target.value)}>
                <option value="">Unassigned</option>
                {directory.map(u => <option key={u.uid} value={u.uid}>{u.name}</option>)}
                <option value={EXTERNAL}>External (lab, designer, agency…)</option>
              </select>
              {ownerMode === EXTERNAL && (
                <input className="mt-1.5 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="Sigma Lab (ext)" value={externalName} onChange={e => setExternalName(e.target.value)} />
              )}
            </div>

            <div>
              <label className="text-[11px] font-semibold text-ink-soft">Due date</label>
              <input type="date" className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                value={dueDate} onChange={e => setDueDate(e.target.value)} />
            </div>

            {status === 'blocked' && (
              <div>
                <label className="text-[11px] font-semibold text-ink-soft">Why is it blocked?</label>
                <input className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                  placeholder="Sigma Lab still running the 18d study" value={blockedReason}
                  onChange={e => setBlockedReason(e.target.value)} />
              </div>
            )}

            <div>
              {/* Where the work actually lives. For artwork that is a Canva or Figma document: MFlow
                  holds the LINK and never a copy, so it stays correct as the design iterates. */}
              <label className="text-[11px] font-semibold text-ink-soft">Link</label>
              <input className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                placeholder="https://canva.com/design/… or an MFlow page"
                value={link} onChange={e => setLink(e.target.value)} />
            </div>

            <div>
              {/* Costing lives here. There are deliberately no ₹ fields on a launch — a structured
                  amount would pull in the whole money-gating rule for no gain at this volume. */}
              <label className="text-[11px] font-semibold text-ink-soft">Notes</label>
              <textarea rows={3} className="mt-1 w-full rounded border border-line bg-surface-solid p-2 text-sm text-ink"
                value={notes} onChange={e => setNotes(e.target.value)} />
            </div>
          </div>

          {item.link && (isExternalLink(item.link) ? (
            <a href={item.link} target="_blank" rel="noopener noreferrer"
              className="block rounded-xl border border-line bg-surface px-3 py-2 text-center text-xs font-bold text-ink-soft hover:border-accent hover:text-ink">
              Open in {linkLabel(item.link)} ↗
            </a>
          ) : (
            <Link to={item.link}
              className="block rounded-xl border border-line bg-surface px-3 py-2 text-center text-xs font-bold text-ink-soft hover:border-accent hover:text-ink">
              Open {linkLabel(item.link)} →
            </Link>
          ))}

          {error && <p className="text-xs font-semibold text-bad">{error}</p>}

          <button disabled={busy} onClick={save}
            className="w-full rounded-full bg-linear-to-r from-accent to-accent-2 py-2 text-sm font-bold text-white disabled:opacity-40">
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button disabled={busy} onClick={remove} className="w-full py-1.5 text-sm text-bad">Remove this item</button>
          <button onClick={onClose} className="w-full py-1.5 text-sm text-ink-soft">Cancel</button>
        </div>
      </div>
    </div>
  )
}
