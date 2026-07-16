import { useCallback, useEffect, useRef, useState } from 'react'
import { Volume2, VolumeX, SlidersHorizontal, Play } from 'lucide-react'
import { apiGet, apiPost } from '../api/client'
import {
  speechSupported, speak, cancelSpeech, flagUtterance, KNOWN_FLAG_TYPES, titleCaseType,
  loadEnabled, saveEnabled, loadSpokenTypes, saveSpokenTypes,
} from './announce'

// The Andon board behind the Watch Tower's "Live alarms board →" link: open SystemFlags
// for this org that need a human now. Managers see all; the API filters by audience/role.
interface SystemFlag {
  _id: string
  type: string
  severity: 'info' | 'warning' | 'critical'
  audience: string[]
  message: string
  source: string
  payload?: Record<string, unknown>
  status: 'open' | 'acknowledged' | 'resolved'
  createdAt: string
  // Live-computed conditions (e.g. a PO that can't be filled from stock). Read-only: they clear on
  // their own when the underlying stock/PO changes, so there's nothing to acknowledge or resolve.
  derived?: boolean
}

const sevColor = (s: SystemFlag['severity']) =>
  s === 'critical' ? 'bg-red-100 text-red-800 border-red-300'
  : s === 'warning' ? 'bg-amber-100 text-amber-800 border-amber-300'
  : 'bg-blue-50 text-blue-700 border-blue-200'

const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`
}

// The board renders a capped, critical-first slice; `total` is the full open count so we can note
// how many are hidden. Older/lower-severity alarms surface as the shown ones get resolved.
interface FlagsResponse { flags: SystemFlag[]; total: number; limit: number }

export default function FlagsPage() {
  const [data, setData] = useState<FlagsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const flags = data?.flags ?? null

  // ── spoken announcements ───────────────────────────────────────────────────────────────────────
  // A floor screen wired to a Bluetooth speaker can read new alarms aloud. Which types get spoken and
  // whether it's on are remembered per-machine. We only ever speak alarms that appear AFTER the page
  // loads — never the backlog already on screen.
  const [announceOn, setAnnounceOn] = useState(() => loadEnabled())
  const [spokenTypes, setSpokenTypes] = useState<string[]>(() => loadSpokenTypes())
  const [showVoice, setShowVoice] = useState(false)
  const [testText, setTestText] = useState('') // custom line for the Test button; blank = auto sample
  const seenIds = useRef<Set<string>>(new Set())
  const primed = useRef(false) // first data pass only marks the backlog seen; it is never spoken

  const toggleType = (type: string) => {
    setSpokenTypes(prev => {
      const next = prev.includes(type) ? prev.filter(t => t !== type) : [...prev, type]
      saveSpokenTypes(next)
      return next
    })
  }

  const toggleAnnounce = () => {
    const next = !announceOn
    setAnnounceOn(next)
    saveEnabled(next)
    if (next) speak('Alarm announcements on.') // confirms the speaker + satisfies the browser autoplay gate
    else cancelSpeech()
  }

  // Speak any newly-arrived alarm whose type the operator chose. Runs on every poll refresh.
  useEffect(() => {
    if (!flags) return
    const fresh = flags.filter(f => !seenIds.current.has(f._id))
    fresh.forEach(f => seenIds.current.add(f._id)) // mark seen whether or not we speak, so toggling on later stays quiet
    if (!primed.current) { primed.current = true; return } // never announce the initial backlog
    if (!announceOn) return
    const chosen = new Set(spokenTypes)
    const toSay = fresh.filter(f => f.status === 'open' && chosen.has(f.type))
    // Cap a burst so ten alarms at once don't monologue.
    toSay.slice(0, 3).forEach(f => speak(flagUtterance(f.severity, f.message)))
    if (toSay.length > 3) speak(`And ${toSay.length - 3} more alarms.`)
  }, [flags, announceOn, spokenTypes])

  const load = useCallback(() => {
    apiGet<FlagsResponse>('/flags').then(setData).catch(e => setError(String(e)))
  }, [])

  useEffect(() => {
    let live = true
    const run = () => apiGet<FlagsResponse>('/flags').then(d => live && setData(d)).catch(e => live && setError(String(e)))
    run()
    const id = setInterval(run, 45_000) // 45s poll, same cadence as the tower
    return () => { live = false; clearInterval(id) }
  }, [])

  const act = async (id: string, verb: 'acknowledge' | 'resolve') => {
    setBusy(id)
    try { await apiPost(`/flags/${id}/${verb}`); load() }
    catch (e) { setError(String(e)) }
    finally { setBusy(null) }
  }

  if (error) return <div className="p-6 text-red-600">Alarms unavailable: {error}</div>
  if (!flags) return <div className="p-6 text-gray-500">Loading alarms…</div>

  // Picker = the known types plus any type currently on the board that isn't in the known list.
  const knownSet = new Set(KNOWN_FLAG_TYPES.map(t => t.type))
  const extraTypes = [...new Set((flags ?? []).map(f => f.type))].filter(t => !knownSet.has(t))
  const pickerTypes = [...KNOWN_FLAG_TYPES, ...extraTypes.map(t => ({ type: t, label: titleCaseType(t) }))]

  return (
    <div className="p-4 md:p-6 space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-xl font-semibold text-gray-800">Live Alarms</h1>
        {speechSupported() && (
          <div className="flex items-center gap-2">
            <button onClick={toggleAnnounce}
              className={`flex items-center gap-1.5 text-sm rounded-lg px-3 py-1.5 border ${announceOn ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}>
              {announceOn ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
              {announceOn ? 'Announcing' : 'Announce alarms'}
            </button>
            <button onClick={() => setShowVoice(s => !s)} title="Choose which alarms are read aloud"
              className={`flex items-center gap-1.5 text-sm rounded-lg px-2.5 py-1.5 border ${showVoice ? 'bg-gray-100 border-gray-300' : 'bg-white border-gray-300 hover:bg-gray-50'} text-gray-600`}>
              <SlidersHorizontal className="w-4 h-4" /> Choose
            </button>
          </div>
        )}
      </div>

      {showVoice && (
        <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
          <div className="text-sm font-medium text-gray-700 mb-1">Read these alarms aloud</div>
          {/* Type a line to hear, or leave it blank for an auto sample. Speaks through the SAME path a
              real alarm uses — no waiting, no DB flag. */}
          <div className="flex items-center gap-2 mb-2">
            <input
              value={testText}
              onChange={e => setTestText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
              placeholder="Type a test message… (blank = auto sample)"
              className="flex-1 min-w-0 border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white" />
            <button
              onClick={() => {
                const custom = testText.trim()
                if (custom) { speak(flagUtterance('critical', custom)); return }
                const type = spokenTypes[0]
                if (!type) { speak('No alarm types are selected. Tick at least one to hear it.'); return }
                const label = pickerTypes.find(t => t.type === type)?.label ?? titleCaseType(type)
                speak(flagUtterance('critical', `Test alarm. ${label}. This is a test of the floor speaker.`))
              }}
              className="flex items-center gap-1.5 text-xs rounded-lg px-3 py-1.5 border border-emerald-300 bg-white text-emerald-700 hover:bg-emerald-50 shrink-0">
              <Play className="w-3.5 h-3.5" /> Test
            </button>
          </div>
          <p className="text-xs text-gray-500 mb-2">
            Only new alarms are spoken — the ones already on the board stay quiet. Audio plays to this
            computer’s default output; set your Bluetooth speaker as default to hear it there.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1">
            {pickerTypes.map(t => (
              <label key={t.type} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                <input type="checkbox" checked={spokenTypes.includes(t.type)} onChange={() => toggleType(t.type)} />
                {t.label}
              </label>
            ))}
          </div>
        </div>
      )}

      {flags.length === 0 ? (
        <div className="rounded-lg bg-green-50 text-green-700 px-4 py-6 text-center">
          No open alarms — nothing needs a human right now.
        </div>
      ) : (
        <>
        {data && data.total > flags.length && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-4 py-2 text-sm">
            Showing the top {flags.length} of {data.total} open alarms (most critical first). Resolve some to reveal the rest.
          </div>
        )}
        <div className="rounded-lg border border-gray-200 divide-y">
          {flags.map(f => (
            <div key={f._id} className={`px-4 py-3 flex items-start justify-between gap-4 border-l-4 ${sevColor(f.severity)}`}>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs uppercase font-bold tracking-wide">{f.severity}</span>
                  <span className="text-xs text-gray-500">· {f.type} · {f.source} · {f.derived ? 'live' : ago(f.createdAt)}</span>
                </div>
                <div className="font-medium mt-0.5">{f.message}</div>
                {f.status === 'acknowledged' && <div className="text-xs mt-0.5 opacity-70">acknowledged — someone is on it</div>}
                {f.derived && <div className="text-xs mt-0.5 opacity-70">clears automatically once stock is received or the PO ships</div>}
              </div>
              <div className="flex gap-2 whitespace-nowrap">
                {/* Derived flags are read-only — the condition, not a person, closes them. */}
                {!f.derived && f.status === 'open' && (
                  <button onClick={() => act(f._id, 'acknowledge')} disabled={busy === f._id}
                    className="text-xs px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-50">
                    Acknowledge
                  </button>
                )}
                {!f.derived && (
                  <button onClick={() => act(f._id, 'resolve')} disabled={busy === f._id}
                    className="text-xs px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-50">
                    Resolve
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        </>
      )}
    </div>
  )
}
