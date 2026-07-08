import TaskDurationConfig from '../models/TaskDurationConfig'

// A task's duration is linear in the volume of work it processes:
//   expectedMinutes = setupMinutes + perUnitMinutes × volume
// Fixed tasks (inspection, approval, QC gates) use perUnitMinutes 0 → constant.
// Editable per-org via TaskDurationConfig (the two numbers only; basis is code-level).
export type UnitBasis = 'kg' | 'units' | 'none'
export interface DurationModel { setupMinutes: number; perUnitMinutes: number }

// Which job quantity a task's volume scales on. Volume tasks: kg (grain in) or
// units (pouches out). Everything else is fixed work → 'none'.
export const TASK_UNIT_BASIS: Record<string, UnitBasis> = {
  miller_milling: 'kg',
  siever_sieve_run: 'kg',
  blender_blend_mix: 'kg',   // assembly-blend: mixing scales with output kg
  packer_code_all_pouches: 'units',
  packer_apply_labels: 'units',
  packer_box_and_carton: 'units',
  packer_box_and_carton_machine: 'units',   // machine-filled Pack card (faster fill benchmark)
}

// Seeded baselines, calibrated so each volume task ≈ its old flat default at a
// reference of 1000 kg / 1000 units (~¼ setup, ¾ variable). Fixed tasks keep the
// old constant as setup with perUnit 0. Tune per-org in the Task Durations UI.
// Only the task types the CURRENT graph actually creates (flour + repack/outsourced + blend). Dead
// steps folded/removed over W1–W4 (standalone fill/seal, log-choker, post-run clean, photo review,
// metal detection, dispatch task, receive-goods) were dropped from this table — in-flight jobs keep
// their already-stored expectedMinutes, so nothing regresses.
export const DEFAULT_DURATION_MODEL: Record<string, DurationModel> = {
  qm_grain_inspection:          { setupMinutes: 20, perUnitMinutes: 0 },
  miller_milling:               { setupMinutes: 30, perUnitMinutes: 0.15 },
  blender_blend_mix:            { setupMinutes: 20, perUnitMinutes: 0.08 }, // placeholder — tune per real blend throughput
  qm_trial_psd_check:           { setupMinutes: 15, perUnitMinutes: 0 },
  siever_sieve_setup:           { setupMinutes: 30, perUnitMinutes: 0 },
  siever_sieve_run:             { setupMinutes: 20, perUnitMinutes: 0.10 },
  qm_flour_moisture_test:       { setupMinutes: 20, perUnitMinutes: 0 },
  qm_release_batch_code:        { setupMinutes: 15, perUnitMinutes: 0 },
  packer_print_sample_pouches:  { setupMinutes: 20, perUnitMinutes: 0 },
  packer_code_all_pouches:      { setupMinutes: 10, perUnitMinutes: 0.05 },
  packer_apply_labels:          { setupMinutes: 10, perUnitMinutes: 0.02 },
  qm_qc_gate_2:                 { setupMinutes: 20, perUnitMinutes: 0 },
  qm_incoming_goods_check:      { setupMinutes: 20, perUnitMinutes: 0 },
  // Merged Fill + Seal + Carton card. Manual fill combines the three old steps (fill 0.10 + seal 0.05
  // + carton 0.03 ≈ 0.18/unit); machine fill is faster on the fill portion (0.04 + 0.05 + 0.03 ≈ 0.12).
  packer_box_and_carton:         { setupMinutes: 25, perUnitMinutes: 0.18 },
  packer_box_and_carton_machine: { setupMinutes: 20, perUnitMinutes: 0.12 },
}

const FALLBACK_MODEL: DurationModel = { setupMinutes: 60, perUnitMinutes: 0 }

export function unitBasisFor(taskType: string): UnitBasis {
  return TASK_UNIT_BASIS[taskType] ?? 'none'
}

// The duration key for a task. The Pack card is split by fill method: a machine fill scales on its
// own (faster) benchmark, everything else keys on its taskType.
export function benchmarkKeyFor(taskType: string, fillMethod?: 'machine' | 'manual' | null): string {
  return taskType === 'packer_box_and_carton' && fillMethod === 'machine' ? 'packer_box_and_carton_machine' : taskType
}

// Override (per-org) wins over seeded default over fallback. Volume is ignored for 'none'-basis
// tasks. A machine fill resolves to the packer_fill_pouches_machine benchmark. Floored at 1 minute.
export function expectedMinutesFor(
  taskType: string, volume: number, overrides: Record<string, DurationModel>,
  fillMethod?: 'machine' | 'manual' | null,
): number {
  const key = benchmarkKeyFor(taskType, fillMethod)
  const model = overrides[key] ?? DEFAULT_DURATION_MODEL[key] ?? FALLBACK_MODEL
  const vol = unitBasisFor(key) === 'none' ? 0 : Math.max(0, Number(volume) || 0)
  return Math.max(1, Math.round(model.setupMinutes + model.perUnitMinutes * vol))
}

// Load an org's overrides as taskType → {setupMinutes, perUnitMinutes} (empty if none).
export async function loadDurationOverrides(orgId: string): Promise<Record<string, DurationModel>> {
  const docs = await TaskDurationConfig.find({ orgId })
    .select('taskType setupMinutes perUnitMinutes').lean()
  const map: Record<string, DurationModel> = {}
  for (const d of docs) {
    map[d.taskType as string] = {
      setupMinutes: Number(d.setupMinutes) || 0,
      perUnitMinutes: Number(d.perUnitMinutes) || 0,
    }
  }
  return map
}

// The volume of work a task processes, by its unit basis. kg → job.qty (grain in),
// units → job.targetUnits (pouches out), none → 0. All are known at task creation.
export function taskVolume(
  taskType: string, job: { qty?: number | null; targetUnits?: number | null },
): number {
  const basis = unitBasisFor(taskType)
  if (basis === 'kg') return Number(job.qty) || 0
  if (basis === 'units') return Number(job.targetUnits) || 0
  return 0
}
