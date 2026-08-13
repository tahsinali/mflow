import { test } from 'vitest'
import assert from 'assert'
import { workflowFor, flourWorkflow, packingOnlyWorkflow, outsourcedWorkflow, repackWorkflow } from './workflows/flour'

test('workflow selection', () => {
  // Mode selects the right template. In-house milling is now plan-driven (Mill Plan + job-less
  // production runs), so a NEW in-house job gets the packing-only graph, not the full flourWorkflow —
  // flourWorkflow is still exported/used for its internal shape (tests below) and by in-flight jobs.
  assert.strictEqual(workflowFor('in_house'), packingOnlyWorkflow)
  assert.strictEqual(workflowFor('outsourced'), outsourcedWorkflow)
  assert.strictEqual(workflowFor('repack'), repackWorkflow)
})

test('flour sieve setup folded into Sieve Run; sample print+photo merged into one step', () => {
  const types = flourWorkflow.map(t => t.taskType)
  // All sieve prep folds into the single Sieve Run card now: confirm-mesh, pre-run-clean, AND the
  // Sieve Setup step itself (mesh grade + integrity + pre-clean live on the run card).
  assert.ok(!types.includes('siever_confirm_mesh_fitted'), 'confirm-mesh task should be merged away')
  assert.ok(!types.includes('siever_clean_sieve_pre_run'), 'pre-run-clean task should be merged away')
  assert.ok(!types.includes('siever_sieve_setup'), 'sieve setup folded into the sieve run card')
  const run = flourWorkflow.find(t => t.taskType === 'siever_sieve_run')!
  assert.deepEqual(run.dependsOn, ['qm_grain_inspection'], 'sieve run inherits setup gating (grain inspection)')
  assert.equal(run.startsAfter, 'miller_milling', 'sieve run starts once milling begins (parallel)')
  // W1: Log Choker folded into Sieve Run — the moisture gate follows the run directly now.
  assert.ok(!types.includes('siever_log_choker'), 'log-choker task should be folded into sieve run')
  const moisture = flourWorkflow.find(t => t.taskType === 'qm_flour_moisture_test')!
  assert.deepEqual(moisture.dependsOn, ['siever_sieve_run'], 'moisture gate now follows the sieve run directly')
  // #1: Post-run clean is folded into the Sieve Run card as checkboxes — no standalone task, and the
  // moisture gate is the sieving-track leaf (nothing depends on it; it feeds the shared flour pool).
  assert.ok(!types.includes('siever_clean_sieve_post_run'), 'post-run clean folded into the sieve run card')
  assert.equal(flourWorkflow.filter(t => t.dependsOn.includes('qm_flour_moisture_test')).length, 0,
    'nothing depends on the moisture gate — it feeds the pool')
  // The upload-photo task was folded into print-sample.
  assert.ok(!types.includes('packer_upload_sample_photo'), 'upload-photo task should be merged away')
  // The QM photo-REVIEW task AND the packer sample-PRINT task are both folded into Apply Batch Code —
  // coding follows batch-code release directly (QM sign-off is now a required checkbox on that card).
  assert.ok(!types.includes('qm_review_batch_code_photo'), 'photo-review task should be folded away')
  assert.ok(!types.includes('packer_print_sample_pouches'), 'sample-print task folded into Apply Batch Code')
  const code = flourWorkflow.find(t => t.taskType === 'packer_code_all_pouches')!
  assert.deepEqual(code.dependsOn, ['qm_release_batch_code'])
})

test('Phase 2B: QC Gate + metal-detection CCP folded into the terminal Pack card (no separate QM gate)', () => {
  const types = flourWorkflow.map(t => t.taskType)
  assert.ok(!types.includes('qm_metal_detection'), 'standalone metal-detection task should be merged away')
  assert.ok(!types.includes('qm_qc_gate_2'), 'the separate QC Gate task is folded into the Pack card on new jobs')
  // The Pack card is the terminal packer step and now carries the folded QC — nothing trails it.
  const pack = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.ok(!flourWorkflow.some(t => t.dependsOn.includes('packer_box_and_carton')), 'nothing depends on the Pack card')
  assert.strictEqual(pack.roleRequired, 'packer')
})

test('W4: fill + seal + carton merged into one terminal Pack card', () => {
  const types = flourWorkflow.map(t => t.taskType)
  assert.ok(!types.includes('packer_fill_pouches'), 'fill folded into the Pack card')
  assert.ok(!types.includes('packer_seal_pouches'), 'seal folded into the Pack card')
  const pack = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.deepEqual(pack.dependsOn, ['packer_code_all_pouches', 'packer_apply_labels'], 'Pack follows coding + labels directly')
})

test('repack = incoming QC (root) + full packing line (merged Pack card); no inventory_receive_goods', () => {
  // Incoming-goods inspection is now the root (lots declared at inspection, drawn at the Pack card).
  // Then the packing line (batch code → code → labels → Pack card → QC Gate). No grain inspection
  // / milling / sieving. The Pack card is terminal (WS-2 #10 removed the dispatch task).
  assert.deepEqual(
    repackWorkflow.map(t => t.taskType),
    [
      'qm_incoming_goods_check',
      'qm_release_batch_code',
      'packer_code_all_pouches', 'packer_apply_labels',  // sample-print folded into Apply Batch Code
      'packer_box_and_carton',   // W4 fill+seal+carton + Phase 2B folded QC gate — terminal card
    ],
  )
  // inventory_receive_goods step retired — lots are pre-inwarded and declared at inspection.
  assert.ok(!repackWorkflow.some(t => t.taskType === 'inventory_receive_goods'))
  // qm_incoming_goods_check is the root (no dependsOn).
  const insp = repackWorkflow.find(t => t.taskType === 'qm_incoming_goods_check')!
  assert.deepEqual(insp.dependsOn, [])
  // Phase 2B: no separate QC gate / metal-detection task — both folded onto the Pack card.
  assert.ok(!repackWorkflow.some(t => t.taskType === 'qm_qc_gate_2'))
  assert.ok(!repackWorkflow.some(t => t.taskType === 'qm_metal_detection'))
  // W4: fill/seal are folded into the terminal Pack card (the fill point for repack — raw draw fires
  // there); no standalone fill/seal tasks. Batch code follows the incoming-goods check.
  assert.ok(!repackWorkflow.some(t => t.taskType === 'packer_fill_pouches'))
  assert.ok(!repackWorkflow.some(t => t.taskType === 'packer_seal_pouches'))
  const code = repackWorkflow.find(t => t.taskType === 'qm_release_batch_code')!
  assert.deepEqual(code.dependsOn, ['qm_incoming_goods_check'])
  // The Pack card converges on coding + labels only (drawing the declared lots for repack), not this
  // job's moisture/QC.
  const pack = repackWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.deepEqual(pack.dependsOn, ['packer_code_all_pouches', 'packer_apply_labels'])
})

test('outsourced = incoming QC (root) → Pack card (terminal, folded QC); no inventory_receive_goods', () => {
  // Incoming-goods inspection is the root (lots declared at inspection; drawn at challan dispatch).
  // Phase 2B: the separate QC Gate 2 task is gone — its release checks + metal-detection CCP are folded
  // onto the terminal Pack card, which now follows the incoming check directly. No packing line (goods
  // arrive filled & sealed). Dispatch is the Challan action (WS-2 #10).
  assert.deepEqual(
    outsourcedWorkflow.map(t => t.taskType),
    ['qm_incoming_goods_check', 'packer_box_and_carton'],
  )
  // inventory_receive_goods step retired.
  assert.ok(!outsourcedWorkflow.some(t => t.taskType === 'inventory_receive_goods'))
  // qm_incoming_goods_check is the root (no dependsOn).
  const insp = outsourcedWorkflow.find(t => t.taskType === 'qm_incoming_goods_check')!
  assert.deepEqual(insp.dependsOn, [])
  // No filling/milling/sieving on already-finished goods; no separate QC-gate task.
  assert.ok(!outsourcedWorkflow.some(t => ['packer_fill_pouches', 'miller_milling', 'siever_sieve_run', 'qm_qc_gate_2'].includes(t.taskType)))
  // The Pack card (now carrying the folded QC + metal-detection CCP) follows the incoming check directly.
  const carton = outsourcedWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.deepEqual(carton.dependsOn, ['qm_incoming_goods_check'])
})
