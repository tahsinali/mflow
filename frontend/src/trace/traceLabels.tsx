import { Sprout, Cog, Filter, ShieldCheck, Package, Truck, type LucideIcon } from 'lucide-react'

// Floor vocabulary for the traceability view — turns internal task tokens, roles, and logged readings
// into plain words a manager or auditor recognises. Built once here so the on-screen trace and the PDF
// report read the same, and so a future customer-facing view is a thin skin over the same dictionary.

export type StageId = 'intake' | 'milling' | 'sieving' | 'quality' | 'packing' | 'dispatch'

export interface Stage { id: StageId; label: string; Icon: LucideIcon; tint: string; dot: string }

// Ordered phases of a batch's journey. `tint` styles the timeline dot/icon; `dot` the ribbon node.
export const STAGES: Stage[] = [
  { id: 'intake',   label: 'Intake',   Icon: Sprout,      tint: 'bg-amber-50 text-amber-600 ring-amber-200',   dot: 'bg-amber-500' },
  { id: 'milling',  label: 'Milling',  Icon: Cog,         tint: 'bg-orange-50 text-orange-600 ring-orange-200', dot: 'bg-orange-500' },
  { id: 'sieving',  label: 'Sieving',  Icon: Filter,      tint: 'bg-sky-50 text-sky-600 ring-sky-200',          dot: 'bg-sky-500' },
  { id: 'quality',  label: 'Quality',  Icon: ShieldCheck, tint: 'bg-violet-50 text-violet-600 ring-violet-200', dot: 'bg-violet-500' },
  { id: 'packing',  label: 'Packing',  Icon: Package,     tint: 'bg-emerald-50 text-emerald-600 ring-emerald-200', dot: 'bg-emerald-500' },
  { id: 'dispatch', label: 'Dispatch', Icon: Truck,       tint: 'bg-blue-50 text-blue-600 ring-blue-200',       dot: 'bg-blue-500' },
]
export const stageById = (id: StageId) => STAGES.find(s => s.id === id)!

// taskType → { friendly step name, which stage it belongs to }
const TASK_META: Record<string, { label: string; stage: StageId }> = {
  qm_incoming_goods_check:     { label: 'Incoming Goods Check', stage: 'intake' },
  qm_grain_inspection:         { label: 'Grain Lot Assignment', stage: 'intake' },
  miller_milling:              { label: 'Milling',              stage: 'milling' },
  blender_blend_mix:           { label: 'Blend & Mix',          stage: 'packing' },
  siever_sieve_setup:          { label: 'Sieve Setup',          stage: 'sieving' },
  siever_sieve_run:            { label: 'Sieving',              stage: 'sieving' },
  siever_log_choker:           { label: 'Choker Logged',        stage: 'sieving' },
  siever_clean_sieve_post_run: { label: 'Sieve Cleaning',       stage: 'sieving' },
  qm_trial_psd_check:          { label: 'Trial PSD Check',      stage: 'quality' },
  qm_flour_moisture_test:      { label: 'Moisture Test',        stage: 'quality' },
  qm_metal_detection:          { label: 'Metal Detection',      stage: 'quality' },
  qm_qc_gate_2:                { label: 'Quality Gate',         stage: 'quality' },
  qm_release_batch_code:       { label: 'Batch Code Released',  stage: 'quality' },
  qm_review_batch_code_photo:  { label: 'Batch Code Photo Reviewed', stage: 'quality' },
  packer_print_sample_pouches: { label: 'Sample Pouch Printed', stage: 'packing' },
  packer_code_all_pouches:     { label: 'Batch Code Applied',   stage: 'packing' },
  packer_apply_labels:         { label: 'Labels Applied',       stage: 'packing' },
  packer_fill_pouches:         { label: 'Pouches Filled',       stage: 'packing' },
  packer_seal_pouches:         { label: 'Pouches Sealed',       stage: 'packing' },
  packer_box_and_carton:       { label: 'Boxed & Cartoned',     stage: 'packing' },
  dispatcher_dispatch:         { label: 'Dispatched',           stage: 'dispatch' },
}

const ROLE_LABELS: Record<string, string> = {
  quality_manager: 'Quality Manager', plant_manager: 'Plant Manager', ops_manager: 'Ops Manager',
  supervisor: 'Supervisor', miller: 'Miller', siever: 'Siever', packer: 'Packer',
  dispatcher: 'Dispatcher', inventory_manager: 'Inventory Manager',
}

const titleCase = (s: string) => s.replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim()

export const taskLabel = (taskType: string) => TASK_META[taskType]?.label ?? titleCase(taskType)
export const stageForTask = (taskType: string): StageId => TASK_META[taskType]?.stage ?? 'quality'
export const roleLabel = (role: string) => ROLE_LABELS[role] ?? titleCase(role)

// Known readings get a unit + clean label; anything else falls back to a title-cased key.
const READING_LABELS: Record<string, { label: string; unit?: string }> = {
  moisture: { label: 'Moisture', unit: '%' }, moisturePct: { label: 'Moisture', unit: '%' },
  temperature: { label: 'Temperature', unit: '°C' }, temp: { label: 'Temperature', unit: '°C' },
  fineness: { label: 'Fineness' }, quality: { label: 'Quality' },
  count: { label: 'Count' }, units: { label: 'Units' }, drumCount: { label: 'Drums' },
}

// Drop internal plumbing from logged readings: ids, references, photos, raw timestamps, nested blobs.
const isInternalKey = (k: string) => /(^_)|(id$)|(uid$)|(by$)|(at$)|photo|url|signature/i.test(k)
// Free-text fields rendered as their own labelled row, not squeezed into a reading chip.
// (sensoryNotes is the legacy single field; the five attributes replaced it.)
const PROSE_KEYS = new Set(['sensoryNotes', 'appearance', 'aroma', 'tearability', 'mouthfeel', 'taste'])
const looksLikeObjectId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v)

export interface Reading { label: string; value: string }

/** Turn a task's completionData into a short list of human-readable readings, hiding internal fields. */
export function readingsFrom(data: Record<string, unknown> | undefined | null): Reading[] {
  if (!data) return []
  const out: Reading[] = []
  for (const [k, v] of Object.entries(data)) {
    if (v === null || v === undefined || v === '') continue
    if (isInternalKey(k) || looksLikeObjectId(v) || PROSE_KEYS.has(k)) continue
    if (typeof v === 'object') continue // skip nested blobs — not reader-friendly
    const meta = READING_LABELS[k]
    const label = meta?.label ?? titleCase(k)
    let value: string
    if (typeof v === 'boolean') value = v ? 'Yes' : 'No'
    else value = `${v}${meta?.unit ?? ''}`
    out.push({ label, value })
  }
  return out
}

// "48 min" / "1 h 12 min" / "2 h"
export function formatDuration(minutes: number | null | undefined): string | null {
  if (minutes == null || !isFinite(minutes) || minutes < 0) return null
  const m = Math.round(minutes)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60), rem = m % 60
  return rem ? `${h} h ${rem} min` : `${h} h`
}

const fmtTime = (d: Date) => d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
const fmtDay = (d: Date) => d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit' })

/** "28 Jun · 2:14 PM → 3:02 PM" (date once when same day) or a single timestamp / em-dash. */
export function formatWhen(start: unknown, end: unknown): string {
  const s = start ? new Date(start as any) : null
  const e = end ? new Date(end as any) : null
  const sOk = s && !isNaN(s.getTime()), eOk = e && !isNaN(e.getTime())
  if (sOk && eOk) {
    const sameDay = s!.toDateString() === e!.toDateString()
    return sameDay
      ? `${fmtDay(s!)} · ${fmtTime(s!)} → ${fmtTime(e!)}`
      : `${fmtDay(s!)}, ${fmtTime(s!)} → ${fmtDay(e!)}, ${fmtTime(e!)}`
  }
  if (sOk) return `Started ${fmtDay(s!)} · ${fmtTime(s!)}`
  if (eOk) return `${fmtDay(e!)} · ${fmtTime(e!)}`
  return '—'
}

export function formatDateTime(v: unknown): string {
  if (!v) return '—'
  const d = new Date(v as any)
  return isNaN(d.getTime()) ? '—' : `${fmtDay(d)} · ${fmtTime(d)}`
}

export function formatDate(v: unknown): string {
  if (!v) return '—'
  const d = new Date(v as any)
  return isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

// Task status → reader-facing chip (text + classes). Tasks are locked|ready|in_progress|done.
export function statusChip(status: string): { text: string; cls: string } {
  switch (status) {
    case 'done': return { text: 'Done', cls: 'bg-emerald-50 text-emerald-700' }
    case 'in_progress': return { text: 'In progress', cls: 'bg-blue-50 text-blue-700' }
    case 'ready': return { text: 'Waiting', cls: 'bg-amber-50 text-amber-700' }
    case 'locked': return { text: 'Not started', cls: 'bg-gray-100 text-gray-500' }
    default: return { text: titleCase(status), cls: 'bg-gray-100 text-gray-600' }
  }
}
