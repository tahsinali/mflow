import { useState } from 'react'
import { Link } from 'react-router-dom'
import Badge from '../ui/Badge'
import { isExternalLink, linkLabel } from './links'
import { itemTone } from './itemState'
import type { Launch, LaunchItem, LaunchStage, LaunchStageBlock, StageTone } from './types'

// One launch, rendered as its OWN nine-stage board. There is no roll-up strip and no separate detail
// page: every launch on the page shows all nine columns with all items visible.
//
// The nine stages are columns, never a position — a launch carries no stage field. Read left to
// right this looks like progress; it never claims to be, because each column's colour is computed
// from its own items alone with no ordering between them.

// --- tone → chrome. Mirrors the approved mockup exactly. ---
const COL: Record<StageTone, string> = {
  ok: 'border-good-edge',
  idle: 'border-line',
  na: 'border-line border-dashed',
  late: 'border-[1.5px] border-warn shadow-[0_0_0_3px_var(--color-warn-soft)]',
  blocked: 'border-[1.5px] border-bad shadow-[0_0_0_3px_var(--color-bad-soft)]',
}
const HEAD: Record<StageTone, string> = {
  ok: 'bg-good-band text-good-ink',
  idle: 'bg-line-soft text-ink-soft',
  na: 'bg-line-soft text-ink-faint',
  late: 'bg-warn text-white',
  blocked: 'bg-bad text-white',
}
const BODY: Record<StageTone, string> = {
  ok: 'bg-good-soft', idle: '', na: '', late: 'bg-warn-soft', blocked: 'bg-bad-soft',
}

const ITEM_MARK: Record<string, string> = { done: '✓', blocked: '⛔', na: '—', open: '○' }

// A done item inside an amber or red column keeps neutral ink rather than going green on a pink
// ground — otherwise the exception it sits beside stops reading as the exception.
function itemClasses(item: LaunchItem, tone: StageTone): { row: string; mark: string } {
  const loudColumn = tone === 'late' || tone === 'blocked'
  // WHAT the state is comes from the shared classifier (itemState.ts); only HOW it is painted is
  // the board's own business — hence the loud-column exception below, which has no calendar analogue.
  switch (itemTone(item)) {
    case 'na': return { row: 'text-ink-faint font-medium', mark: 'text-ink-faint' }
    case 'blocked': return { row: 'text-bad font-extrabold', mark: 'text-bad' }
    case 'done': return loudColumn
      ? { row: 'text-ink-soft font-semibold', mark: 'text-ink-soft' }
      : { row: 'text-good-ink font-semibold', mark: 'text-good' }
    case 'late': return { row: 'text-warn font-bold', mark: 'text-warn' }
    default: return { row: 'text-ink-soft font-semibold', mark: 'text-ink-faint' }
  }
}

// Exceptions read INLINE in the item text, so a healthy board stays quiet and only problems get wordy.
function exceptionOf(item: LaunchItem): string {
  if (item.status === 'done' || item.status === 'na') return ''
  const who = item.ownerName || ''
  const when = item.daysLate === null ? '' : item.daysLate === 0 ? 'due today' : `${item.daysLate}d late`
  const parts = [who, when].filter(Boolean)
  if (item.status === 'blocked' && !parts.length) return item.blockedReason ? ` — ${item.blockedReason}` : ' — blocked'
  return parts.length ? ` — ${parts.join(', ')}` : ''
}

const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : null

function StageColumn({ block, onItem, onAdd, filtered }: {
  block: LaunchStageBlock
  onItem: (i: LaunchItem) => void
  onAdd: (stage: LaunchStage, title: string) => Promise<void>
  /** Item-level filter active: the tile shows a subset, so it reports a match count, not progress. */
  filtered: boolean
}) {
  const tone = block.tone
  // Adding a task happens IN the column it belongs to, so the stage is implied by where you clicked
  // rather than picked from a dropdown. Enter saves and keeps the box open for the next one; Escape
  // (or clicking away from an empty box) closes it. Blur deliberately does NOT save — a stray click
  // shouldn't create a half-typed task.
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit() {
    const title = draft.trim()
    if (!title || busy) return
    setBusy(true)
    try { await onAdd(block.stage, title); setDraft('') } finally { setBusy(false) }
  }

  return (
    <div className={`overflow-hidden rounded-2xl border bg-surface backdrop-blur-lg ${COL[tone]}`}>
      <div className={`flex items-center justify-between gap-1 px-2 py-1.5 text-[9.5px] font-extrabold uppercase tracking-[0.6px] ${HEAD[tone]}`}>
        <span className="truncate">{block.label}</span>
        <span className="flex-none tabular-nums">
          {filtered ? block.items.length : tone === 'na' ? 'n/a' : `${block.done}/${block.total}`}
        </span>
      </div>
      <div className={`space-y-1.5 p-2 ${BODY[tone]}`}>
        {block.items.map(item => {
          const cls = itemClasses(item, tone)
          return (
            <div key={item.key} className={`flex items-start gap-1.5 text-[11px] leading-[1.35] ${cls.row}`}>
              <span className={`flex-none text-[10px] leading-[1.25] ${cls.mark}`}>{ITEM_MARK[item.status]}</span>
              <button type="button" onClick={() => onItem(item)}
                className={`flex-1 text-left hover:underline ${item.status === 'na' ? 'line-through' : ''}`}>
                {item.title}{exceptionOf(item)}
              </button>
              {/* The text opens the sheet; the arrow goes straight to where the work happens —
                  an in-app page via the router, or a Canva/Figma document in a new tab. */}
              {item.link && (isExternalLink(item.link) ? (
                <a href={item.link} target="_blank" rel="noopener noreferrer"
                  title={`Open in ${linkLabel(item.link)}`}
                  className="flex-none text-[10px] text-ink-faint hover:text-accent">↗</a>
              ) : (
                <Link to={item.link} title={`Open ${linkLabel(item.link)}`}
                  className="flex-none text-[10px] text-ink-faint hover:text-accent">↗</Link>
              ))}
            </div>
          )
        })}
        {!block.items.length && !adding && <p className="text-[11px] font-medium text-ink-faint">—</p>}

        {/* Hidden while filtering: a task added into a filtered view would usually vanish on save. */}
        {filtered ? null : adding ? (
          <input autoFocus disabled={busy} value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); void submit() }
              if (e.key === 'Escape') { setDraft(''); setAdding(false) }
            }}
            onBlur={() => { if (!draft.trim()) setAdding(false) }}
            placeholder="New task…"
            className="w-full rounded border border-line bg-surface-solid px-1.5 py-1 text-[11px] leading-[1.35] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none disabled:opacity-50" />
        ) : (
          <button type="button" onClick={() => setAdding(true)}
            className="flex w-full items-center gap-1.5 text-left text-[11px] font-semibold leading-[1.35] text-ink-faint hover:text-accent">
            <span className="flex-none text-[10px] leading-[1.25]">+</span>
            <span>Add task</span>
          </button>
        )}
      </div>
    </div>
  )
}

export default function LaunchBoard({ launch, onItem, onHeader, onAddItem, filtered = false, open, onToggle }: {
  launch: Launch
  onItem: (item: LaunchItem) => void
  onHeader: () => void
  onAddItem: (stage: LaunchStage, title: string) => Promise<void>
  filtered?: boolean
  /** Collapsed by default — the page is a stack of launches, and ten tiles each is a wall. */
  open: boolean
  onToggle: () => void
}) {
  const c = launch.counts
  const meta = [launch.category, launch.targetChannel, launch.ownerName, `${c.done} of ${c.total} done`]
    .filter(Boolean).join(' · ')
  const target = fmtDate(launch.targetLaunchDate)
  // A stage with nothing left to show is noise once you are filtering; unfiltered, every stage
  // stays visible even when empty, because an empty column is itself information about the launch.
  const visible = filtered ? launch.stages.filter(s => s.items.length) : launch.stages

  return (
    <section className="mb-5">
      {/* The whole header row toggles the board — a big target, since expanding is now the common
          action. The NAME keeps its own job (opening the edit sheet) and stops the click there. */}
      <div onClick={onToggle} role="button" tabIndex={0}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } }}
        aria-expanded={open}
        className="flex cursor-pointer flex-wrap items-center justify-between gap-3 rounded-xl px-1 py-1 pb-2.5 hover:bg-line-soft">
        <div className="flex items-center gap-2">
          <span aria-hidden="true"
            className={`flex-none text-[10px] text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`}>▶</span>
          <div>
            <button type="button" onClick={e => { e.stopPropagation(); onHeader() }}
              className="font-display text-[15px] font-semibold tracking-[-0.2px] text-ink hover:underline">
              {launch.name}
            </button>
            <div className="mt-0.5 text-[11.5px] font-medium text-ink-faint">{meta}</div>
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          {c.blocked > 0 && <Badge tone="bad">{c.blocked} blocked</Badge>}
          {c.overdue > 0 && <Badge tone="warn">{c.overdue} overdue</Badge>}
          {!c.blocked && !c.overdue && launch.status === 'active' && <Badge tone="good">On track</Badge>}
          {launch.status === 'live' && <Badge tone="good">Live</Badge>}
          {launch.status === 'parked' && <Badge tone="neutral">Parked</Badge>}
          {launch.status === 'killed' && <Badge tone="neutral">Killed</Badge>}
          {target && <span className="text-[11.5px] font-semibold text-ink-soft">target <b className="font-extrabold text-ink">{target}</b></span>}
        </div>
      </div>
      {/* Ten columns is a desktop shape. On a phone the tiles STACK VERTICALLY instead — one
          full-width tile per stage, read top to bottom — rather than forcing a sideways scrag
          through a wide board. The left-to-right reading is a desktop affordance, not the
          meaning: the meaning is per-tile and survives either orientation.

          While FILTERING, stages with no surviving task are dropped rather than drawn empty, and
          the grid stops reserving nine fixed tracks so the survivors reflow and fill the width.
          Holding the nine-column shape would leave a row of blank tiles and gaps behind every
          search — clutter that only grows as launches do. Unfiltered, the board keeps its exact
          approved nine-column form. */}
      {open && (
      <div className={`-mx-1 px-1 pb-1 ${filtered ? '' : 'lg:overflow-x-auto'}`}>
        <div className={filtered
          ? 'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fill,minmax(190px,1fr))]'
          : 'grid grid-cols-1 gap-2 lg:min-w-[1120px] lg:grid-cols-10 lg:items-stretch'}>
          {visible.map(block => (
            <StageColumn key={block.stage} block={block} onItem={onItem} onAdd={onAddItem} filtered={filtered} />
          ))}
        </div>
      </div>
      )}
    </section>
  )
}
