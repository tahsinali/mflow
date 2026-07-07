import { test } from 'vitest'
import assert from 'assert'
import { workflowFor, flourWorkflow, outsourcedWorkflow, repackWorkflow } from './workflows/flour'

test('workflow selection', () => {
  // Mode selects the right template.
  assert.strictEqual(workflowFor('in_house'), flourWorkflow)
  assert.strictEqual(workflowFor('outsourced'), outsourcedWorkflow)
  assert.strictEqual(workflowFor('repack'), repackWorkflow)
})

test('flour sieve-prep merged into one Sieve Setup; sample print+photo merged into one step', () => {
  const types = flourWorkflow.map(t => t.taskType)
  // The two pre-run sieve steps were folded into Sieve Setup (clicks-saving pass).
  assert.ok(!types.includes('siever_confirm_mesh_fitted'), 'confirm-mesh task should be merged away')
  assert.ok(!types.includes('siever_clean_sieve_pre_run'), 'pre-run-clean task should be merged away')
  const run = flourWorkflow.find(t => t.taskType === 'siever_sieve_run')!
  assert.deepEqual(run.dependsOn, ['siever_sieve_setup'], 'sieve run now depends directly on sieve setup')
  // W1: Log Choker folded into Sieve Run — the moisture gate follows the run directly now.
  assert.ok(!types.includes('siever_log_choker'), 'log-choker task should be folded into sieve run')
  const moisture = flourWorkflow.find(t => t.taskType === 'qm_flour_moisture_test')!
  assert.deepEqual(moisture.dependsOn, ['siever_sieve_run'], 'moisture gate now follows the sieve run directly')
  // Post-run clean is untouched (it follows the moisture gate).
  assert.ok(types.includes('siever_clean_sieve_post_run'))
  // The upload-photo task was folded into print-sample.
  assert.ok(!types.includes('packer_upload_sample_photo'), 'upload-photo task should be merged away')
  // W3: the QM photo-REVIEW task is folded away too — Apply Batch Code follows the sample print
  // directly (QM sign-off is now a required checkbox on that card).
  assert.ok(!types.includes('qm_review_batch_code_photo'), 'photo-review task should be folded away')
  const code = flourWorkflow.find(t => t.taskType === 'packer_code_all_pouches')!
  assert.deepEqual(code.dependsOn, ['packer_print_sample_pouches'])
})

test('#7: metal detection merged into the QC Gate (no standalone task; gate follows sealing)', () => {
  const types = flourWorkflow.map(t => t.taskType)
  assert.ok(!types.includes('qm_metal_detection'), 'standalone metal-detection task should be merged away')
  const gate = flourWorkflow.find(t => t.taskType === 'qm_qc_gate_2')!
  assert.deepEqual(gate.dependsOn, ['packer_seal_pouches'], 'QC Gate now follows sealing directly')
  assert.strictEqual(gate.displayName, 'QC Gate') // #8: renamed from "QC Gate 2"
})

test('repack = incoming QC (root) + full packing line (incl. fill); no inventory_receive_goods', () => {
  // Incoming-goods inspection is now the root (lots declared at inspection, drawn at fill).
  // Then the full packing line (batch code → fill → seal → QC Gate 2 → carton). No grain inspection
  // / milling / sieving. Carton is terminal (WS-2 #10 removed the dispatch task).
  assert.deepEqual(
    repackWorkflow.map(t => t.taskType),
    [
      'qm_incoming_goods_check',
      'qm_release_batch_code',
      'packer_print_sample_pouches',
      'packer_code_all_pouches', 'packer_apply_labels', 'packer_fill_pouches', 'packer_seal_pouches',
      'qm_qc_gate_2', 'packer_box_and_carton',  // #7: metal detection merged into the QC Gate (no standalone task)
    ],
  )
  // inventory_receive_goods step retired — lots are pre-inwarded and declared at inspection.
  assert.ok(!repackWorkflow.some(t => t.taskType === 'inventory_receive_goods'))
  // qm_incoming_goods_check is the root (no dependsOn).
  const insp = repackWorkflow.find(t => t.taskType === 'qm_incoming_goods_check')!
  assert.deepEqual(insp.dependsOn, [])
  // QC Gate now follows sealing directly (metal detection folded in as a discrete CCP check).
  const gate = repackWorkflow.find(t => t.taskType === 'qm_qc_gate_2')!
  assert.deepEqual(gate.dependsOn, ['packer_seal_pouches'])
  assert.ok(!repackWorkflow.some(t => t.taskType === 'qm_metal_detection'))
  // Filling exists (the whole point of repack) and batch code follows the incoming-goods check.
  assert.ok(repackWorkflow.some(t => t.taskType === 'packer_fill_pouches'))
  const code = repackWorkflow.find(t => t.taskType === 'qm_release_batch_code')!
  assert.deepEqual(code.dependsOn, ['qm_incoming_goods_check'])
  // Fill's template no longer carries a moisture dep at all (parallelized fill — it converges on
  // coding + labels only, drawing from the shared intermediate-flour pool instead of this job's QC).
  const fill = repackWorkflow.find(t => t.taskType === 'packer_fill_pouches')!
  assert.deepEqual(fill.dependsOn, ['packer_code_all_pouches', 'packer_apply_labels'])
})

test('outsourced = incoming QC (root) → QC Gate 2 → carton (terminal); no inventory_receive_goods', () => {
  // Incoming-goods inspection is the root (lots declared at inspection; drawn at challan dispatch).
  // Then final QC Gate 2, then carton (terminal). No packing line (goods arrive filled & sealed).
  // Dispatch is the Challan action (WS-2 #10).
  assert.deepEqual(
    outsourcedWorkflow.map(t => t.taskType),
    ['qm_incoming_goods_check', 'qm_qc_gate_2', 'packer_box_and_carton'],
  )
  // inventory_receive_goods step retired.
  assert.ok(!outsourcedWorkflow.some(t => t.taskType === 'inventory_receive_goods'))
  // qm_incoming_goods_check is the root (no dependsOn).
  const insp = outsourcedWorkflow.find(t => t.taskType === 'qm_incoming_goods_check')!
  assert.deepEqual(insp.dependsOn, [])
  // No filling/milling/sieving on already-finished goods.
  assert.ok(!outsourcedWorkflow.some(t => ['packer_fill_pouches', 'miller_milling', 'siever_sieve_run'].includes(t.taskType)))
  // QC Gate 2 rewired to follow the incoming check; carton follows QC Gate 2.
  const gate2 = outsourcedWorkflow.find(t => t.taskType === 'qm_qc_gate_2')!
  assert.deepEqual(gate2.dependsOn, ['qm_incoming_goods_check'])
  const carton = outsourcedWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.deepEqual(carton.dependsOn, ['qm_qc_gate_2'])
})
