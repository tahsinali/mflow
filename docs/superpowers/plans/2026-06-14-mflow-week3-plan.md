# MFlow Week 3 — Miller Mill Check Alert Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a 45-minute mill check alert system to the miller's task UI — when a milling run starts, a countdown timer fires after 45 minutes forcing the miller to log mill temperature before continuing.

**Architecture:** Firebase RTDB stores timer state at `/timers/{orgId}/{taskId}` (real-time, survives page refresh). Frontend subscribes to RTDB via `onValue()`. Alert fires client-side when `dueAt` is crossed. No backend timer process — the client drives everything using RTDB as shared state. Mill setup captures mill number + stone gap + RPM in `completionData`. Milling run task card shows countdown instead of generic Mark Done.

**Tech Stack:** React 19, TypeScript, Firebase RTDB (`firebase/database`), Web Audio API (no library — programmatic tone generation), Tailwind v4

**Project root:** `~/code/mflow/`

---

## Session 1: Mill Setup Form

**Goal:** Mill Setup task captures mill number (1–5), stone gap (mm), and RPM. These fields appear as a form in the expanded TaskCard when the task is in_progress.

**Files:**
- Create: `frontend/src/tasks/MillSetupForm.tsx`
- Modify: `frontend/src/tasks/TaskCard.tsx`

- [ ] **Step 1: Create `frontend/src/tasks/MillSetupForm.tsx`**

```typescript
import { useState } from 'react'

interface MillSetupData {
  millNumber: number
  stoneGapMm: number
  rpm: number
}

interface Props {
  onSubmit: (data: MillSetupData) => void
  loading: boolean
}

export default function MillSetupForm({ onSubmit, loading }: Props) {
  const [millNumber, setMillNumber] = useState(1)
  const [stoneGapMm, setStoneGapMm] = useState<number | ''>('')
  const [rpm, setRpm] = useState<number | ''>('')

  const handleSubmit = () => {
    if (stoneGapMm === '' || rpm === '') return
    onSubmit({ millNumber, stoneGapMm: Number(stoneGapMm), rpm: Number(rpm) })
  }

  return (
    <div className="space-y-3 mt-3">
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">Mill Number</label>
        <select
          value={millNumber}
          onChange={e => setMillNumber(Number(e.target.value))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        >
          {[1, 2, 3, 4, 5].map(n => (
            <option key={n} value={n}>Mill {n}</option>
          ))}
        </select>
      </div>
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">Stone Gap (mm)</label>
        <input
          type="number"
          step="0.1"
          min="0"
          value={stoneGapMm}
          onChange={e => setStoneGapMm(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="e.g. 0.5"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        />
      </div>
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">RPM</label>
        <input
          type="number"
          min="0"
          value={rpm}
          onChange={e => setRpm(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="e.g. 1440"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        />
      </div>
      <button
        onClick={handleSubmit}
        disabled={loading || stoneGapMm === '' || rpm === ''}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
      >
        {loading ? 'Saving…' : 'Complete Setup'}
      </button>
    </div>
  )
}
```

- [ ] **Step 2: Modify `frontend/src/tasks/TaskCard.tsx` to use MillSetupForm**

Add import at top:
```typescript
import MillSetupForm from './MillSetupForm'
```

Replace the `handleTapDone` function and the expanded section to detect `miller_mill_setup`. The full updated `TaskCard.tsx`:

```typescript
import { useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import MillSetupForm from './MillSetupForm'

interface Task {
  _id: string
  taskType: string
  roleRequired: string
  status: string
  sequence: number
  jobId: { _id: string; product: string } | null
  completionData: Record<string, unknown>
}

const TASK_DISPLAY: Record<string, string> = {
  inv_receive_grain: 'Receive Grain Delivery',
  qm_grain_inspection: 'Grain Inspection',
  miller_mill_setup: 'Mill Setup',
  miller_clean_mill_pre_run: 'Pre-Run Mill Clean',
  miller_trial_run: 'Trial Run (2kg)',
  qm_trial_psd_check: 'Trial PSD Check',
  miller_log_hopper_input: 'Log Hopper Input',
  miller_full_milling_run: 'Full Milling Run',
  miller_clean_mill_post_run: 'Post-Run Mill Clean',
  siever_sieve_setup: 'Sieve Setup',
  siever_confirm_mesh_fitted: 'Confirm Mesh Fitted',
  siever_clean_sieve_pre_run: 'Pre-Run Sieve Clean',
  siever_sieve_run: 'Sieve Run',
  siever_label_flour_drums: 'Label Flour Drums',
  siever_log_choker: 'Log Choker Output',
  qm_flour_moisture_test: 'Flour Moisture Test',
  siever_clean_sieve_post_run: 'Post-Run Sieve Clean',
  qm_qc_gate_1: 'QC Gate 1',
  packer_print_sample_pouches: 'Print Sample Pouches',
  packer_upload_sample_photo: 'Upload Pouch Photo',
  qm_review_batch_code_photo: 'Review Batch Code Photo',
  packer_code_all_pouches: 'Code All Pouches',
  packer_fill_pouches: 'Fill Pouches',
  packer_seal_pouches: 'Seal Pouches',
  qm_metal_detection: 'Metal Detection',
  qm_qc_gate_2: 'QC Gate 2',
  packer_box_and_carton: 'Box & Carton',
  dispatcher_dispatch: 'Dispatch',
}

export default function TaskCard({ task, onComplete }: { task: Task; onComplete: () => void }) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState(false)

  const product = task.jobId?.product || 'Unknown Product'
  const displayName = TASK_DISPLAY[task.taskType] || task.taskType

  const handleStart = async () => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
      onComplete()
    } catch (err) {
      console.error('Failed to start task', err)
    } finally {
      setLoading(false)
    }
  }

  const handleTapDone = async (completionData: Record<string, unknown> = { method: 'tap_done' }) => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/complete`, {
        completionData,
        userName: user?.displayName,
      })
      onComplete()
    } catch (err) {
      console.error('Failed to complete task', err)
    } finally {
      setLoading(false)
    }
  }

  const statusColor = task.status === 'in_progress'
    ? 'border-l-orange-400 bg-orange-50'
    : 'border-l-blue-400 bg-white'

  const isMillSetup = task.taskType === 'miller_mill_setup'

  return (
    <div className={`border-l-4 ${statusColor} rounded-lg p-4 shadow-sm`}>
      <div className="flex items-start justify-between cursor-pointer" onClick={() => setExpanded(!expanded)}>
        <div>
          <p className="text-xs text-gray-400 mb-0.5">{product}</p>
          <p className="font-semibold text-gray-900">{displayName}</p>
          <span className={`inline-block mt-1 text-xs px-2 py-0.5 rounded-full ${
            task.status === 'in_progress' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'
          }`}>
            {task.status === 'in_progress' ? 'In Progress' : 'Ready'}
          </span>
        </div>
        <span className="text-gray-300 text-lg ml-2">{expanded ? '▲' : '▼'}</span>
      </div>

      {expanded && (
        <div className="mt-4 space-y-2">
          {task.status === 'ready' && (
            <button
              onClick={handleStart}
              disabled={loading}
              className="w-full bg-blue-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
            >
              {loading ? 'Starting…' : 'Start Task'}
            </button>
          )}
          {task.status === 'in_progress' && (
            isMillSetup ? (
              <MillSetupForm
                loading={loading}
                onSubmit={(data) => handleTapDone({ ...data, method: 'mill_setup_form' })}
              />
            ) : (
              <button
                onClick={() => handleTapDone()}
                disabled={loading}
                className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
              >
                {loading ? 'Saving…' : 'Mark Done'}
              </button>
            )
          )}
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 3: Verify TypeScript compiles**

```bash
cd ~/code/mflow/frontend && npx tsc --noEmit
```

Expected: zero errors.

- [ ] **Step 4: Test in browser**

1. Start backend: `cd ~/code/mflow/backend && npm run dev`
2. Start frontend: `cd ~/code/mflow/frontend && npm run dev`
3. Log in as raja@millstory.in
4. If no tasks visible, run: `cd ~/code/mflow/backend && npx ts-node src/seed-test-job.ts` — then as inventory + quality manager complete their tasks first to unlock miller tasks
5. Start "Mill Setup" task → expand → you should see the Mill Number / Stone Gap / RPM form
6. Fill in values and hit "Complete Setup" → task disappears (completed)

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow
git add frontend/src/tasks/MillSetupForm.tsx frontend/src/tasks/TaskCard.tsx
git commit -m "feat: mill setup form captures mill number, stone gap, RPM"
```

---

## Session 2: Milling Run Timer

**Goal:** When the miller starts `miller_full_milling_run`, a 45-minute countdown timer is written to Firebase RTDB and displayed in the task card.

**Files:**
- Create: `frontend/src/miller/useMillTimer.ts`
- Create: `frontend/src/miller/MillCountdown.tsx`
- Modify: `frontend/src/tasks/TaskCard.tsx`

- [ ] **Step 1: Create `frontend/src/miller/useMillTimer.ts`**

This hook manages a single mill timer in RTDB. It writes the timer when the milling run starts, subscribes to it, and returns the current state.

```typescript
import { useEffect, useState } from 'react'
import { ref, set, onValue, off, update } from 'firebase/database'
import { db } from '../firebase'

export interface MillTimerData {
  jobId: string
  millNumber: number
  millerUid: string
  millerName: string
  startedAt: number
  dueAt: number
  checkCount: number
  status: 'active' | 'checked' | 'stopped'
  lastCheckAt: number | null
  lastTemperature: number | null
}

export function useMillTimer(orgId: string, taskId: string) {
  const [timer, setTimer] = useState<MillTimerData | null>(null)

  useEffect(() => {
    if (!taskId || !orgId) return
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
    onValue(timerRef, (snap) => {
      setTimer(snap.val() as MillTimerData | null)
    })
    return () => off(timerRef)
  }, [orgId, taskId])

  const startTimer = async (data: {
    jobId: string
    millNumber: number
    millerUid: string
    millerName: string
  }) => {
    const now = Date.now()
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
    await set(timerRef, {
      ...data,
      startedAt: now,
      dueAt: now + 45 * 60 * 1000,
      checkCount: 0,
      status: 'active',
      lastCheckAt: null,
      lastTemperature: null,
    } satisfies MillTimerData)
  }

  const resetTimer = async (temperature: number) => {
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
    const now = Date.now()
    await update(timerRef, {
      dueAt: now + 45 * 60 * 1000,
      checkCount: (timer?.checkCount ?? 0) + 1,
      status: 'active',
      lastCheckAt: now,
      lastTemperature: temperature,
    })
  }

  const stopTimer = async () => {
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
    await update(timerRef, { status: 'stopped' })
  }

  return { timer, startTimer, resetTimer, stopTimer }
}
```

- [ ] **Step 2: Create `frontend/src/miller/MillCountdown.tsx`**

A live countdown that re-renders every second using `setInterval`.

```typescript
import { useEffect, useState } from 'react'

interface Props {
  dueAt: number
  onExpired: () => void
}

function formatTime(ms: number): string {
  if (ms <= 0) return '00:00'
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export default function MillCountdown({ dueAt, onExpired }: Props) {
  const [remaining, setRemaining] = useState(dueAt - Date.now())

  useEffect(() => {
    const interval = setInterval(() => {
      const r = dueAt - Date.now()
      setRemaining(r)
      if (r <= 0) {
        clearInterval(interval)
        onExpired()
      }
    }, 1000)
    return () => clearInterval(interval)
  }, [dueAt, onExpired])

  const urgent = remaining < 5 * 60 * 1000  // last 5 minutes
  const color = remaining <= 0
    ? 'text-red-600'
    : urgent
      ? 'text-orange-500'
      : 'text-green-600'

  return (
    <div className="text-center py-3">
      <p className="text-xs text-gray-400 mb-1">Mill check in</p>
      <p className={`text-4xl font-mono font-bold ${color}`}>
        {formatTime(remaining)}
      </p>
      {urgent && remaining > 0 && (
        <p className="text-xs text-orange-500 mt-1">Check coming up soon</p>
      )}
      {remaining <= 0 && (
        <p className="text-xs text-red-600 mt-1">Mill check required!</p>
      )}
    </div>
  )
}
```

- [ ] **Step 3: Modify `frontend/src/tasks/TaskCard.tsx` — add milling run timer**

Add imports at top:
```typescript
import { useMillTimer } from '../miller/useMillTimer'
import MillCountdown from '../miller/MillCountdown'
import { useAuth } from '../auth/AuthContext'
```

Add mill number state and timer hook inside the component (after existing state declarations):
```typescript
const [millNumber, setMillNumber] = useState(1)
const [timerExpired, setTimerExpired] = useState(false)
const isMillingRun = task.taskType === 'miller_full_milling_run'
const { timer, startTimer, stopTimer } = useMillTimer(
  user?.orgId ?? '',
  isMillingRun ? task._id : ''
)
```

Replace the `handleStart` function with a version that also writes the RTDB timer for milling runs:
```typescript
const handleStart = async () => {
  setLoading(true)
  try {
    await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
    if (isMillingRun && user) {
      await startTimer({
        jobId: task.jobId?._id ?? '',
        millNumber,
        millerUid: user.uid,
        millerName: user.displayName,
      })
    }
    onComplete()
  } catch (err) {
    console.error('Failed to start task', err)
  } finally {
    setLoading(false)
  }
}
```

Replace the `handleTapDone` function to also stop the timer for milling runs:
```typescript
const handleTapDone = async (completionData: Record<string, unknown> = { method: 'tap_done' }) => {
  setLoading(true)
  try {
    if (isMillingRun) await stopTimer()
    await apiPost(`/tasks/${task._id}/complete`, {
      completionData,
      userName: user?.displayName,
    })
    onComplete()
  } catch (err) {
    console.error('Failed to complete task', err)
  } finally {
    setLoading(false)
  }
}
```

In the expanded section, add milling run specific UI. Replace the `task.status === 'ready'` block with:
```typescript
{task.status === 'ready' && (
  <div className="space-y-3">
    {isMillingRun && (
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">Mill Number</label>
        <select
          value={millNumber}
          onChange={e => setMillNumber(Number(e.target.value))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        >
          {[1, 2, 3, 4, 5].map(n => (
            <option key={n} value={n}>Mill {n}</option>
          ))}
        </select>
      </div>
    )}
    <button
      onClick={handleStart}
      disabled={loading}
      className="w-full bg-blue-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
    >
      {loading ? 'Starting…' : isMillingRun ? 'Start Milling Run' : 'Start Task'}
    </button>
  </div>
)}
```

Replace the `task.status === 'in_progress'` block with:
```typescript
{task.status === 'in_progress' && (
  isMillSetup ? (
    <MillSetupForm
      loading={loading}
      onSubmit={(data) => handleTapDone({ ...data, method: 'mill_setup_form' })}
    />
  ) : isMillingRun ? (
    <div className="space-y-3">
      {timer && timer.status === 'active' && (
        <MillCountdown
          dueAt={timer.dueAt}
          onExpired={() => setTimerExpired(true)}
        />
      )}
      {!timer && (
        <p className="text-xs text-gray-400 text-center">Starting timer…</p>
      )}
      <button
        onClick={() => handleTapDone({ method: 'milling_complete', checkCount: timer?.checkCount ?? 0 })}
        disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
      >
        {loading ? 'Saving…' : 'Milling Complete'}
      </button>
    </div>
  ) : (
    <button
      onClick={() => handleTapDone()}
      disabled={loading}
      className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
    >
      {loading ? 'Saving…' : 'Mark Done'}
    </button>
  )
)}
```

- [ ] **Step 4: Verify TypeScript**

```bash
cd ~/code/mflow/frontend && npx tsc --noEmit
```

Expected: zero errors.

- [ ] **Step 5: Test in browser**

1. Log in as raja@millstory.in
2. Progress through tasks until `miller_full_milling_run` is ready
3. Expand the card → should see Mill Number dropdown + "Start Milling Run" button
4. Click Start → task turns orange (in_progress)
5. Expand again → should see a countdown timer (starting from ~45:00)
6. Open Firebase RTDB console (console.firebase.google.com → mflow-millstory → Realtime Database) → verify `/timers/millstory-noida/{taskId}` was written

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow
git add frontend/src/miller/useMillTimer.ts frontend/src/miller/MillCountdown.tsx frontend/src/tasks/TaskCard.tsx
git commit -m "feat: milling run writes 45-min RTDB timer, shows countdown in task card"
```

---

## Session 3: Mill Check Alert

**Goal:** When the 45-minute countdown expires, an audio alarm plays and a full-screen modal appears. The miller must log temperature to dismiss it and reset the timer.

**Files:**
- Create: `frontend/src/miller/audioAlert.ts`
- Create: `frontend/src/miller/MillCheckAlert.tsx`
- Modify: `frontend/src/tasks/TaskCard.tsx`

- [ ] **Step 1: Create `frontend/src/miller/audioAlert.ts`**

Uses Web Audio API — no audio files needed. Plays a repeating double-beep pattern.

```typescript
let audioCtx: AudioContext | null = null

function getCtx(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext()
  return audioCtx
}

function beep(ctx: AudioContext, frequency: number, startTime: number, duration: number) {
  const oscillator = ctx.createOscillator()
  const gainNode = ctx.createGain()
  oscillator.connect(gainNode)
  gainNode.connect(ctx.destination)
  oscillator.frequency.value = frequency
  oscillator.type = 'sine'
  gainNode.gain.setValueAtTime(0.4, startTime)
  gainNode.gain.exponentialRampToValueAtTime(0.001, startTime + duration)
  oscillator.start(startTime)
  oscillator.stop(startTime + duration)
}

let alarmInterval: ReturnType<typeof setInterval> | null = null

export function startAlarm() {
  const ctx = getCtx()
  const playPattern = () => {
    const now = ctx.currentTime
    beep(ctx, 880, now, 0.2)
    beep(ctx, 880, now + 0.3, 0.2)
  }
  playPattern()
  alarmInterval = setInterval(playPattern, 1500)
}

export function stopAlarm() {
  if (alarmInterval) {
    clearInterval(alarmInterval)
    alarmInterval = null
  }
}
```

- [ ] **Step 2: Create `frontend/src/miller/MillCheckAlert.tsx`**

Full-screen overlay that cannot be dismissed without submitting temperature.

```typescript
import { useState, useEffect } from 'react'
import { startAlarm, stopAlarm } from './audioAlert'

interface Props {
  millNumber: number
  checkCount: number
  onSubmit: (temperature: number, notes: string) => Promise<void>
}

export default function MillCheckAlert({ millNumber, checkCount, onSubmit }: Props) {
  const [temperature, setTemperature] = useState<number | ''>('')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    startAlarm()
    return () => stopAlarm()
  }, [])

  const handleSubmit = async () => {
    if (temperature === '') return
    setLoading(true)
    stopAlarm()
    try {
      await onSubmit(Number(temperature), notes)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-red-600 flex flex-col items-center justify-center p-6">
      <div className="w-full max-w-sm bg-white rounded-2xl p-6 shadow-2xl">
        <div className="text-center mb-6">
          <div className="text-5xl mb-3">⚠️</div>
          <h1 className="text-2xl font-bold text-gray-900">Mill Check Required</h1>
          <p className="text-gray-500 mt-1">Mill {millNumber} · Check #{checkCount + 1}</p>
        </div>

        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium text-gray-700 block mb-1">
              Mill Temperature (°C) <span className="text-red-500">*</span>
            </label>
            <input
              type="number"
              value={temperature}
              onChange={e => setTemperature(e.target.value === '' ? '' : Number(e.target.value))}
              placeholder="e.g. 45"
              autoFocus
              className="w-full border-2 border-gray-300 rounded-lg px-3 py-3 text-lg text-center focus:outline-none focus:border-blue-500"
            />
          </div>
          <div>
            <label className="text-sm font-medium text-gray-700 block mb-1">Notes (optional)</label>
            <input
              type="text"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Any observations…"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </div>
          <button
            onClick={handleSubmit}
            disabled={loading || temperature === ''}
            className="w-full bg-blue-600 text-white rounded-lg py-3 text-lg font-bold disabled:opacity-50"
          >
            {loading ? 'Logging…' : 'Log Check & Continue'}
          </button>
        </div>
      </div>
    </div>
  )
}
```

- [ ] **Step 3: Modify `frontend/src/tasks/TaskCard.tsx` — wire alert to timer expiry**

Add import:
```typescript
import MillCheckAlert from '../miller/MillCheckAlert'
```

Update the hook destructure to include `resetTimer`:
```typescript
const { timer, startTimer, resetTimer, stopTimer } = useMillTimer(
  user?.orgId ?? '',
  isMillingRun ? task._id : ''
)
```

In the JSX, render `MillCheckAlert` when `timerExpired` is true and task is in_progress. Add this **above** the existing task card `<div>` (so it overlays the whole screen):
```typescript
{isMillingRun && timerExpired && task.status === 'in_progress' && timer && (
  <MillCheckAlert
    millNumber={timer.millNumber}
    checkCount={timer.checkCount}
    onSubmit={async (temperature, notes) => {
      await resetTimer(temperature)
      setTimerExpired(false)
    }}
  />
)}
```

Also update `MillCountdown`'s `onExpired` to set `timerExpired`:
```typescript
<MillCountdown
  dueAt={timer.dueAt}
  onExpired={() => setTimerExpired(true)}
/>
```

(This is already in Session 2's code — just confirm it's wired.)

- [ ] **Step 4: Verify TypeScript**

```bash
cd ~/code/mflow/frontend && npx tsc --noEmit
```

Expected: zero errors.

- [ ] **Step 5: Test in browser**

For fast testing, temporarily change the timer duration. In `useMillTimer.ts`, change `45 * 60 * 1000` to `10 * 1000` (10 seconds) to test the alert quickly:

1. Log in as raja@millstory.in
2. Start the milling run task
3. Wait ~10 seconds → screen should turn red, alarm should sound, modal appears
4. Enter a temperature and submit → alarm stops, modal closes, countdown resets
5. After testing, restore `45 * 60 * 1000` in `useMillTimer.ts`

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow
git add frontend/src/miller/audioAlert.ts frontend/src/miller/MillCheckAlert.tsx frontend/src/tasks/TaskCard.tsx
git commit -m "feat: mill check alert with audio alarm and full-screen temperature log"
```

---

## Session 4: Multi-Machine Status Bar

**Goal:** A sticky status bar at the top of TaskQueue shows all active mill timers for this org — each mill shows its number and time remaining with a color indicator.

**Files:**
- Create: `frontend/src/miller/useAllMillTimers.ts`
- Create: `frontend/src/miller/MillStatusBar.tsx`
- Modify: `frontend/src/tasks/TaskQueue.tsx`

- [ ] **Step 1: Create `frontend/src/miller/useAllMillTimers.ts`**

Subscribes to the entire `/timers/{orgId}/` path and returns all active timers.

```typescript
import { useEffect, useState } from 'react'
import { ref, onValue, off } from 'firebase/database'
import { db } from '../firebase'
import type { MillTimerData } from './useMillTimer'

export interface ActiveMillTimer extends MillTimerData {
  taskId: string
}

export function useAllMillTimers(orgId: string) {
  const [timers, setTimers] = useState<ActiveMillTimer[]>([])

  useEffect(() => {
    if (!orgId) return
    const timersRef = ref(db, `timers/${orgId}`)
    onValue(timersRef, (snap) => {
      const data = snap.val() as Record<string, MillTimerData> | null
      if (!data) {
        setTimers([])
        return
      }
      const active = Object.entries(data)
        .filter(([, t]) => t.status === 'active')
        .map(([taskId, t]) => ({ ...t, taskId }))
      setTimers(active)
    })
    return () => off(timersRef)
  }, [orgId])

  return timers
}
```

- [ ] **Step 2: Create `frontend/src/miller/MillStatusBar.tsx`**

A horizontal scrollable bar showing each active mill with a live countdown.

```typescript
import { useEffect, useState } from 'react'
import { useAllMillTimers } from './useAllMillTimers'
import { useAuth } from '../auth/AuthContext'

function LiveRemaining({ dueAt }: { dueAt: number }) {
  const [remaining, setRemaining] = useState(dueAt - Date.now())

  useEffect(() => {
    const interval = setInterval(() => setRemaining(dueAt - Date.now()), 1000)
    return () => clearInterval(interval)
  }, [dueAt])

  const mins = Math.max(0, Math.floor(remaining / 60000))
  const secs = Math.max(0, Math.floor((remaining % 60000) / 1000))
  const label = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  const color = remaining <= 0
    ? 'bg-red-100 text-red-700 border-red-300'
    : remaining < 5 * 60 * 1000
      ? 'bg-orange-100 text-orange-700 border-orange-300'
      : 'bg-green-100 text-green-700 border-green-300'

  return (
    <span className={`text-xs font-mono font-bold ${color}`}>{label}</span>
  )
}

export default function MillStatusBar() {
  const { user } = useAuth()
  const timers = useAllMillTimers(user?.orgId ?? '')

  if (timers.length === 0) return null

  return (
    <div className="bg-gray-800 px-4 py-2 flex gap-3 overflow-x-auto">
      <span className="text-xs text-gray-400 shrink-0 self-center">Mills:</span>
      {timers.map(t => (
        <div
          key={t.taskId}
          className="flex items-center gap-1.5 bg-gray-700 rounded-lg px-3 py-1.5 shrink-0"
        >
          <span className="text-xs text-white font-medium">Mill {t.millNumber}</span>
          <span className="text-gray-500">·</span>
          <LiveRemaining dueAt={t.dueAt} />
        </div>
      ))}
    </div>
  )
}
```

- [ ] **Step 3: Modify `frontend/src/tasks/TaskQueue.tsx` — add MillStatusBar**

Add import at top:
```typescript
import MillStatusBar from '../miller/MillStatusBar'
```

Add `<MillStatusBar />` inside the sticky header, right after the existing header `<div>`:
```typescript
<div className="bg-white border-b px-4 py-3 flex items-center justify-between sticky top-0">
  <div>
    <p className="text-xs text-gray-400">MFlow</p>
    <p className="font-semibold text-gray-900">{user?.displayName}</p>
  </div>
  <button onClick={logout} className="text-sm text-gray-400">Sign out</button>
</div>
<MillStatusBar />
```

- [ ] **Step 4: Verify TypeScript**

```bash
cd ~/code/mflow/frontend && npx tsc --noEmit
```

Expected: zero errors.

- [ ] **Step 5: Test in browser**

1. Log in as raja@millstory.in with an active milling run
2. Below the header, a dark status bar should appear: "Mills: Mill 2 · 42:17" (or whatever remaining time)
3. The countdown updates live every second
4. Open a second browser tab, log in as another miller (if you have one) and start a second milling run → both mills should appear in the status bar
5. When a timer hits < 5 minutes, it turns orange. At 0 it turns red.

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow
git add frontend/src/miller/useAllMillTimers.ts frontend/src/miller/MillStatusBar.tsx frontend/src/tasks/TaskQueue.tsx
git commit -m "feat: multi-machine mill status bar with live countdowns"
```

---

## Notes for Implementation

**Firebase RTDB security rules:** A real, enforceable rules file now lives at `mflow/database.rules.json` (wired via `mflow/firebase.json`). It is committed but **not yet deployed** — RTDB is still in test mode (open) until someone runs `firebase deploy --only database`. The committed rules enforce `auth.token.orgId === $orgId` on the path and `millerUid === auth.uid` on writes, which closes the cross-tenant and identity-spoofing holes. (The earlier draft in this plan — `".write": "auth != null"` — was too weak and did NOT close those; it has been replaced.)

> ⚠️ Deploying these rules will start enforcing them in dev too. That's intended and the current client already writes conformant data, but smoke-test a milling run after the first deploy.

---

### 🔒 SECURITY HARDENING — required before Week 8 go-live (decision recorded 2026-06-14)

Background automated security review flagged 4 findings on the client-driven RTDB timer design. Status:

| # | Finding | Severity | Fix | Status |
|---|---------|----------|-----|--------|
| 2 | Spoofable `millerUid` / `millerName` | HIGH | RTDB rules (`millerUid === auth.uid`) | ✅ rules written, ⬜ deploy |
| 3 | Cross-tenant write/read via client `orgId` in path | HIGH | RTDB rules (`auth.token.orgId === $orgId`) | ✅ rules written, ⬜ deploy |
| 1 | Client-controlled `dueAt` (alarm deadline forgeable) | HIGH | **Server-authoritative timer** | ⬜ Week 8 |
| 4 | Client-controlled `checkCount` used as HACCP evidence | MEDIUM | **Server-authoritative count** | ⬜ Week 8 |

**DECISION (Tahsin, 2026-06-14):** The backend will own the mill timer and the mill-check count. Findings #1 and #4 cannot be fixed by RTDB rules alone — a value the client is allowed to write can always be forged — so the source of truth must move server-side. Implementation is deferred to Week 8 hardening, **but the decision is made now** so that all intervening features (supervisor/plant-manager mill dashboards, mill-check history, HACCP reports/exports) are built treating RTDB timer state and `checkCount` as **read-only display data**, never as trusted evidence.

Week 8 implementation sketch:
- `POST /tasks/:id/start` writes the timer (admin SDK) with server-computed `startedAt` / `dueAt`. Client stops writing the timer directly.
- Each mill check (`resetTimer` / temperature submission) hits an authenticated backend endpoint that increments a server-side counter and records the temperature + timestamp.
- Task completion **ignores** client-supplied `completionData.checkCount`; it reads the authoritative count from server records.
- Tighten `database.rules.json` to `timers/$org/$task` `.write: false` (admin SDK only); client keeps read access for live display.

**HARD RULE:** Do not run real production / floor data on the current client-trusted design. `checkCount` is HACCP audit evidence — records written before #4 is fixed cannot be retroactively trusted. #1 and #4 must land before any real milling data is recorded.

---

### 🏭 MILL-CHECK PRODUCTION-READINESS — Week 8 design (recorded 2026-06-14)

**Framing:** V0 (this branch) shipped only the **alert UI** — a client-side countdown, audio alarm, and temperature-log modal. The machinery that makes a mill check an actual *control* — enforcement, reliable notification, durable records, and reporting — does **not** exist yet. Three separate gaps were identified, and **all three are solved by the same change: make the timer server-authoritative.** This section is the consolidated design; it supersedes treating the security items in isolation (the 🔒 section above is concern #1 of three).

**The three stacked concerns:**
1. **Security/integrity** (findings #1, #4 above) — client can forge the deadline and the check count.
2. **Reliability** — the alarm is 100% client-side, so it only fires if the miller's browser tab is open **and** foregrounded on an awake device. It silently fails when the tab is backgrounded (timer throttling), the device is locked/asleep, the tab is closed, or the browser crashes. As built it assumes someone stares at the tab for the whole run.
3. **Enforcement / persistence / reporting** — see current-state audit below.

**Current-state behavior if a miller forgets to log a check (verified against code):**
- *Workflow block?* Only cosmetic and only in a live tab — the red modal covers the screen but is leaky (a page refresh exposes a ~1s window where "Milling Complete" is clickable; if the tab isn't open the modal never shows). The backend `/tasks/:id/complete` does **zero** validation — it never checks `checkCount` or that a temperature was logged, and unlocks the next role's task regardless.
- *Warning/escalation?* None. No supervisor/QM notification.
- *Reporting?* None — and worse, **the check data isn't persisted.** Each reading is written only to the RTDB `timers` node (which keeps only the *latest* value and is stopped/deleted at run end). On completion only a `checkCount` number lands in `Task.completionData`. The actual temperatures, timestamps, and who-logged-them are never written to MongoDB. **The compliance evidence evaporates when the run ends.**

**Design principle:** the app **cannot** stop the physical mill, so the goal is NOT to hard-block work — it is to make it **impossible to *silently* skip a check.** A skipped check must be loudly recorded as a deviation and escalated; a run completed with missed checks must flag the batch for QM review. Capture + escalate, not hard-block.

**Target design (single server-side rebuild):**
- **Authoritative timer:** `POST /tasks/:id/start` writes the timer server-side (admin SDK) with server-computed `startedAt`/`dueAt`. Client subscribes read-only for live display.
- **Check log persisted to Mongo:** each temperature submission hits an authenticated endpoint that appends a record `{ temperature, at, byUid, byName }` to a durable check-log on the job/task. Server increments the authoritative `checkCount`. RTDB keeps only transient live state.
- **Server watches the deadline:** a Cloud Function (RTDB trigger) or a scheduled checker fires when `dueAt` passes — independent of any client being alive.
- **Reliable notification:** **Firebase Cloud Messaging (FCM)** push wakes the miller's device (service worker) even if the tab is backgrounded/closed. Push is the primary channel; in-app alarm is secondary.
- **Escalation chain:** if not acknowledged within N minutes of `dueAt` → escalate to supervisor, then plant manager, via push then **WhatsApp/SMS** (WhatsApp is near-universal in India; email is unsuitable for real-time floor alerts — reserve email for daily summaries). Each escalation recorded.
- **Deviation handling:** completing a run with missed/late checks marks the batch `qc_hold`/needs-QM-review with the deviation reason recorded, rather than blocking.
- **Reports:** per-job and daily summaries — checks done vs. missed, temperature trend, deviations. This is the actual HACCP audit artifact.

**Open questions to resolve before building (need Tahsin's input):**
- Device reality on the floor: fixed **wall tablets per mill** (kiosk + screen wake-lock), millers' **personal phones**, or both? This drives push setup and whether a kiosk-mode interim is viable for the pilot.
- How many mills run simultaneously, and is a **supervisor physically present** during runs (so escalation has a real target)?
- Escalation timing/targets: grace period (N minutes) and the chain order.

**Interim approach (decided 2026-06-14):** Wall/kiosk tablets are **ruled out** — Tahsin's mill environment is too dusty for fixed tablets to survive. So there is no hardware interim. For now we **keep the current client-side alarm exactly as-is**, used only on a supervised basis, with the explicit understanding that enforcement/persistence/escalation don't exist and it must not be relied on for unsupervised compliance.

**Design consequence of the dust constraint:** the floor device is therefore most likely **millers' personal phones** (kept in a pocket, protected from dust), not shared fixed hardware. A phone is normally locked/backgrounded, which makes the client-only alarm even less reliable and makes **server-side FCM push the essential primary channel** in the Week 8 rebuild — not a nice-to-have. Confirm phone ownership/availability per miller, and consider ruggedized/IP-rated phones if the mill provides devices.

**Testing shortcut:** Change `45 * 60 * 1000` to `10 * 1000` in `useMillTimer.ts` during development. Restore before committing Session 3.

**Mill number source:** V0 has the miller manually select their mill. In a future version, we can pre-fill from the `miller_mill_setup` completionData by fetching sibling tasks from the API.
