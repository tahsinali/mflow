export type Stage = 'milling' | 'sieving' | 'packing' | 'dispatch' | 'inbound'

export interface TaskTemplate {
  taskType: string
  roleRequired: string
  sequence: number
  dependsOn: string[]
  // Optional "start-gate": this task stays locked (even once dependsOn are done) until the named
  // task in the same job *starts* (goes in_progress). Used so sieving only appears once milling begins.
  startsAfter?: string
  displayName: string
  stage: Stage
}

export const flourWorkflow: TaskTemplate[] = [
  // Grain inspection (first task — inventory receipt step removed; grain comes from the job target)
  { taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, dependsOn: [], displayName: 'Grain Inspection', stage: 'milling' },
  // Milling — one host task manages many concurrent mills, each its own
  // pre-clean → setup → trial → running ⇄ cooling → stopped → post-clean.
  { taskType: 'miller_milling', roleRequired: 'miller', sequence: 4, dependsOn: ['qm_grain_inspection'], displayName: 'Milling', stage: 'milling' },
  // Job-level trial PSD — advisory hand-feel, parallel to milling (never gates). Stays hidden until
  // milling STARTS (startsAfter): a particle-size trial needs some milled flour to test, so it
  // shouldn't surface before there's anything milled.
  { taskType: 'qm_trial_psd_check', roleRequired: 'quality_manager', sequence: 6, dependsOn: ['qm_grain_inspection'], startsAfter: 'miller_milling', displayName: 'Trial PSD Check', stage: 'milling' },
  // Sieving runs in PARALLEL with milling — the siever sieves flour as it becomes available.
  // It does NOT wait for milling to finish, but it stays hidden until milling *starts* (startsAfter),
  // so the siever doesn't pick up a variety with nothing yet to sieve. Milled-vs-sieved variance is
  // reconciled afterward by the ops manager, not gated here.
  // Sieve Setup (mesh-grade + mesh-integrity + pre-run clean) is folded INTO the Sieve Run card — one
  // physical "ready the sieve then sieve" act by the same siever, so it's a single card (mesh/integrity/
  // pre-clean/sieved sub-lots/choker/post-clean all recorded in the run's completionData). No separate
  // setup task on new jobs; the run inherits setup's gating (qm_grain_inspection + startsAfter milling).
  // (In-flight jobs created before this keep their own siever_sieve_setup task — SieveSetupForm + handler
  // stay registered.)
  // The Sieve Run card also captures choker (byproduct) output (W1 fold) and the post-run clean.
  // Sieved-flour kg comes from the sub-lots logged during the run.
  { taskType: 'siever_sieve_run', roleRequired: 'siever', sequence: 13, dependsOn: ['qm_grain_inspection'], startsAfter: 'miller_milling', displayName: 'Sieve Run', stage: 'sieving' },
  // Intermediate Goods QC is the sieving-track LEAF: it clears the moisture CCP (flags this run's
  // sub-lots QC-passed) and feeds the shared intermediate-flour pool that packing draws from — nothing
  // in the graph depends on it. Post-Run Sieve Clean is no longer a separate card; its cleaning checks
  // are folded into the Sieve Run card. (In-flight jobs created before this keep their own
  // siever_clean_sieve_post_run task — its form + handler stay registered.)
  { taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager', sequence: 16, dependsOn: ['siever_sieve_run'], displayName: 'Intermediate Goods Quality Check', stage: 'sieving' },
  // QM assigns + releases the batch code for this job (not system-generated). ROOT task: the
  // batch-coding track runs early, in PARALLEL with milling/sieving, so coding is ready by the time
  // flour is. Filling (below) is the convergence point that waits on both coding-done and flour-ready.
  { taskType: 'qm_release_batch_code', roleRequired: 'quality_manager', sequence: 18, dependsOn: [], displayName: 'Release Batch Code', stage: 'packing' },
  // Batch coding + packing.
  // Print the sample pouch AND photograph it for QM review — one packer step (the upload-photo task
  // was merged in: same packer, back-to-back, both were tap-done with no data between them).
  { taskType: 'packer_print_sample_pouches', roleRequired: 'packer', sequence: 19, dependsOn: ['qm_release_batch_code'], displayName: 'Print & Photograph Sample', stage: 'packing' },
  // W3: the separate QM photo-review task (qm_review_batch_code_photo) is REMOVED — its sign-off is now
  // a required "QM approved" checkbox on the Apply Batch Code card. So coding follows the sample print
  // directly. (In-flight jobs created before this keep their own review task; its handler stays registered.)
  { taskType: 'packer_code_all_pouches', roleRequired: 'packer', sequence: 22, dependsOn: ['packer_print_sample_pouches'], displayName: 'Apply Batch Code', stage: 'packing' },
  // Stickering: apply product labels to the pouches. CONDITIONAL — included for every job EXCEPT
  // printed-pouch jobs (those are pre-printed; the code goes straight on them). createTasksForJob
  // drops this task when the SKU's BOM uses a printed_pouch; fill's dep on it is then silently
  // dropped by the .filter(Boolean) wiring (same mechanism repack uses for the missing moisture gate).
  { taskType: 'packer_apply_labels', roleRequired: 'packer', sequence: 22.5, dependsOn: ['packer_code_all_pouches'], displayName: 'Apply Labels', stage: 'packing' },
  // Convergence point: filling unlocks once the batch-coding/label track is done — it no longer waits
  // on this job's own moisture/sieving QC (qm_flour_moisture_test). Filling now draws from the shared
  // intermediate-flour pool (pack-from-stock) rather than this job's own milling/sieving run, so it
  // runs in parallel with sieving/QC instead of behind it. The moisture gate still gates
  // siever_clean_sieve_post_run (this job's sieve line), just not fill. In printed-pouch jobs (no
  // apply_labels) the missing dep is silently dropped at wiring time, so fill waits on whatever
  // remains — the correct behavior.
  // W4: Fill + Seal + Carton are MERGED into one terminal Pack card (packer_box_and_carton) — the
  // packer enters sealed pouches + cartons on a single card. The separate packer_fill_pouches /
  // packer_seal_pouches tasks are dropped from the new-job graph; their forms + handlers + the fill
  // consumption trigger stay registered for in-flight jobs. `packer_box_and_carton` keeps its taskType
  // (terminal: marks the job `completed` + books FG) and now depends on the coding/label track directly.
  { taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, dependsOn: ['packer_code_all_pouches', 'packer_apply_labels'], displayName: 'Pack — Fill, Seal & Carton', stage: 'packing' },
  // #7/#8: Metal Detection is merged INTO the QC Gate as a discrete logged CCP checkbox. W4: QC Gate is
  // now a PARALLEL, NON-BLOCKING stop — it depends on the Pack card (surfaces once packed) but NOTHING
  // depends on it, so it never holds the packer or dispatch. A fail still quarantines the job (qc_hold),
  // so QC catches issues without blocking the line. (In-flight jobs keep their own qm_metal_detection.)
  { taskType: 'qm_qc_gate_2', roleRequired: 'quality_manager', sequence: 26, dependsOn: ['packer_box_and_carton'], displayName: 'QC Gate', stage: 'packing' },
]

// Milling-only (make-to-stock): the milling + sieving stages of the flour workflow, terminating after
// the moisture gate + post-run clean. Produces intermediate flour into the pool (SubLots at sieve run);
// NOTHING is packed. Used by demand provisioning to replenish a blend's component flours.
export const millingOnlyWorkflow: TaskTemplate[] =
  flourWorkflow.filter(t => t.stage === 'milling' || t.stage === 'sieving')

// Inbound step for vendor-supplied goods: a single incoming-goods QC inspection.
// Lots are declared at inspection (qm_incoming_goods_check) by the QM; consumption is drawn from
// those declared lots at the mode's trigger task (fill for repack, dispatch/carton for outsourced).
// The old inventory_receive_goods receipt step has been retired — lots are pre-inwarded via the
// Bulk Inwarding flow and declared by the QM rather than created on-the-fly at receipt.
const INBOUND_STEPS: TaskTemplate[] = [
  { taskType: 'qm_incoming_goods_check', roleRequired: 'quality_manager', sequence: 1, dependsOn: [], displayName: 'Incoming Goods Inspection', stage: 'inbound' },
]

const PACKING_AND_DISPATCH = flourWorkflow.filter(t => t.stage === 'packing' || t.stage === 'dispatch')

// Packing-only: production (grain inspection / milling / trial PSD / sieving / IG moisture QC) is now
// PLAN-DRIVEN — a manager's daily Mill Plan spawns job-less flour lots (services/production.ts) rather
// than per-job milling/sieving tasks. A NEW in-house flour job therefore starts straight at batch-code
// release and runs only the packing line; qm_release_batch_code is already a ROOT in flourWorkflow
// (dependsOn: []), so this is exactly the packing/dispatch slice of flourWorkflow, no dependency
// rewiring needed. Gentle-drain cutover: in-flight jobs created BEFORE this change keep their existing
// qm_grain_inspection/miller_milling/qm_trial_psd_check/siever_sieve_run/qm_flour_moisture_test tasks —
// those templates + their forms/handlers stay registered untouched for them.
export const packingOnlyWorkflow: TaskTemplate[] = PACKING_AND_DISPATCH

// Repack: vendor delivers BULK intermediate goods (e.g. loose spices) that the floor repacks in
// house. Receive + incoming QC, then the full packing line (batch code → fill → seal → metal → QC2
// → carton) → dispatch. No grain inspection / milling / sieving. Batch code is rewired to follow
// the incoming-goods check (there is no in-house intermediate moisture gate in this graph). The
// fill step (packer_fill_pouches) is where the variety stock is drawn down (M5 Slice 4b).
export const repackWorkflow: TaskTemplate[] = [
  ...INBOUND_STEPS,
  ...PACKING_AND_DISPATCH.map(t =>
    t.taskType === 'qm_release_batch_code' ? { ...t, dependsOn: ['qm_incoming_goods_check'] } : t),
]

// Outsourced: vendor delivers already-packed, sealed FINISHED goods (e.g. makhana) that are only
// QC'd and resold. Receive + incoming QC at intake, then the final QC Gate 2, then carton. No
// packing line (goods arrive filled & sealed). QC Gate 2 is rewired to follow the incoming check;
// carton (terminal) follows QC Gate 2. Outsourced variety stock is drawn down at the Challan
// dispatch action (WS-2 #10 removed the dispatch task; flow-through re-homed to challan finalize).
const QC_GATE_2 = flourWorkflow.find(t => t.taskType === 'qm_qc_gate_2')!
const BOX_CARTON = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!

export const outsourcedWorkflow: TaskTemplate[] = [
  ...INBOUND_STEPS,
  { ...QC_GATE_2, dependsOn: ['qm_incoming_goods_check'] },
  { ...BOX_CARTON, dependsOn: ['qm_qc_gate_2'] },
]

// Assembly-blend (Option A2): a finished SKU mixed from existing intermediate flours + non-milled
// additives (e.g. pancake mix). The blend step REPLACES milling+sieving — it consumes the components
// and produces the output variety's sub-lots — then the normal packing line runs unchanged. The
// intermediate-goods moisture gate is kept (rewired onto the blend output). The blend step's
// component consumption is wired in taskEngine (consumeBlend); selection is by ProductConfig.productType.
const MOISTURE_GATE = flourWorkflow.find(t => t.taskType === 'qm_flour_moisture_test')!
// Unlike in-house flour, a blend's fill CANNOT be parallelized off the moisture gate: the in-house
// fill is safe to run ahead of its own job's QC because it draws from the SHARED intermediate-flour
// pool (other jobs' output backs it). A blend's output, by contrast, is produced ONLY by this job's
// own blender_blend_mix step — there is no shared pool to draw from. If fill were left decoupled here
// (inheriting PACKING_AND_DISPATCH's parallelized dependsOn unchanged), a blend job could be filled/
// sealed/cartoned without ever mixing, since consumeBlend's component draw only fires at the mix step.
// So we re-add qm_flour_moisture_test (which in this graph depends on blender_blend_mix) to the PACK
// card's dependsOn (W4: fill/seal/carton merged into packer_box_and_carton), forcing mix → moisture
// gate → pack for blends specifically. Spread a NEW object rather than mutating the shared
// PACKING_AND_DISPATCH/flourWorkflow task — mutating it would re-break the in-house parallelization
// that flourWorkflow (and repackWorkflow, which reuses the same array) rely on.
export const blendWorkflow: TaskTemplate[] = [
  { taskType: 'blender_blend_mix', roleRequired: 'packer', sequence: 4, dependsOn: [], displayName: 'Blend & Mix', stage: 'packing' },
  { ...MOISTURE_GATE, dependsOn: ['blender_blend_mix'] },
  ...PACKING_AND_DISPATCH.map(t =>
    t.taskType === 'packer_box_and_carton'
      ? { ...t, dependsOn: [...t.dependsOn, 'qm_flour_moisture_test'] }
      : t),
]

export type ProductionMode = 'in_house' | 'outsourced' | 'repack'

// Pick the task-graph template for a job's production mode. In-house milling is now plan-driven
// (Mill Plan + job-less production runs, outside the job/task graph), so in-house jobs get the
// packing-only graph — production specifics live in ProductConfig, milling/sieving live in the plan.
export function workflowFor(mode: ProductionMode): TaskTemplate[] {
  if (mode === 'outsourced') return outsourcedWorkflow
  if (mode === 'repack') return repackWorkflow
  return packingOnlyWorkflow
}
