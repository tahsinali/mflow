import TaskDurationConfig from '../models/TaskDurationConfig'

// Seeded baseline expected minutes per task type. Editable per-org via TaskDurationConfig;
// a learned rolling-median can blend in later (the hook is the override map below).
export const DEFAULT_EXPECTED_MINUTES: Record<string, number> = {
  qm_grain_inspection: 20,
  miller_milling: 180,
  qm_trial_psd_check: 15,
  siever_sieve_setup: 30,  // mesh select + integrity + pre-run clean (absorbed those two steps)
  siever_sieve_run: 120,
  siever_log_choker: 10,
  qm_flour_moisture_test: 20,
  siever_clean_sieve_post_run: 15,
  qm_release_batch_code: 15,
  packer_print_sample_pouches: 20,  // print + photograph the sample (absorbed the upload-photo step)
  qm_review_batch_code_photo: 10,
  packer_code_all_pouches: 60,
  packer_apply_labels: 30,
  packer_fill_pouches: 120,
  packer_seal_pouches: 60,
  qm_metal_detection: 20,
  qm_qc_gate_2: 20,
  packer_box_and_carton: 45,
  dispatcher_dispatch: 30,
  inventory_receive_goods: 30,
  qm_incoming_goods_check: 20,
}

const FALLBACK_MINUTES = 60

// Override (per-org config) wins, else seeded default, else fallback.
export function expectedMinutesFor(taskType: string, overrides: Record<string, number>): number {
  if (Number.isFinite(overrides[taskType])) return overrides[taskType]
  return DEFAULT_EXPECTED_MINUTES[taskType] ?? FALLBACK_MINUTES
}

// Load an org's overrides as a plain taskType→minutes map (empty if none configured).
export async function loadDurationOverrides(orgId: string): Promise<Record<string, number>> {
  const docs = await TaskDurationConfig.find({ orgId }).select('taskType expectedMinutes').lean()
  const map: Record<string, number> = {}
  for (const d of docs) map[d.taskType as string] = d.expectedMinutes as number
  return map
}
