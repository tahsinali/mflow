import { test } from 'vitest'
import assert from 'assert'
import { flourWorkflow, blendWorkflow } from './workflows/flour'

// W4: fill + seal are merged into the terminal Pack card (packer_box_and_carton). The parallelization
// property now lives on the Pack card: in-house draws from a shared QC-passed flour pool, so it must
// NOT wait on this job's own moisture/sieving gate; a blend has no shared pool, so it must.

test('W4: fill/seal tasks are gone from the flour graph — Pack card is the terminal packing step', () => {
  assert.ok(!flourWorkflow.some(t => t.taskType === 'packer_fill_pouches'), 'no standalone fill task')
  assert.ok(!flourWorkflow.some(t => t.taskType === 'packer_seal_pouches'), 'no standalone seal task')
  const pack = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.ok(pack, 'Pack card exists')
})

test('W4: in-house Pack card does not depend on this job\'s moisture/sieving QC (shared-pool parallelization)', () => {
  const pack = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.ok(!pack.dependsOn.includes('qm_flour_moisture_test'), 'Pack card must not wait on this job\'s sieving QC')
  // still gated on the coding + label track
  assert.ok(pack.dependsOn.includes('packer_code_all_pouches'))
  assert.ok(pack.dependsOn.includes('packer_apply_labels'))
})

test('W4: blend Pack card re-couples to the mix/moisture gate (no shared pool to parallelize against)', () => {
  const blendPack = blendWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.ok(blendPack, 'blend Pack card exists')
  assert.ok(
    blendPack.dependsOn.includes('qm_flour_moisture_test'),
    'blend Pack must wait on the moisture gate (which depends on blender_blend_mix), or a blend could be packed without ever mixing',
  )
  // still gated on coding + labels, same as in-house
  assert.ok(blendPack.dependsOn.includes('packer_code_all_pouches'))
  assert.ok(blendPack.dependsOn.includes('packer_apply_labels'))

  // The in-house flour Pack card must be untouched — proves the re-coupling was done via a spread
  // (new object), not by mutating the shared PACKING_AND_DISPATCH/flourWorkflow task.
  const flourPack = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.ok(!flourPack.dependsOn.includes('qm_flour_moisture_test'), 'flour Pack must stay parallelized (unaffected by the blend fix)')
})

test('Phase 2B: QC is folded onto the terminal Pack card — no separate QC-gate task, nothing trails Pack', () => {
  assert.ok(!flourWorkflow.some(t => t.taskType === 'qm_qc_gate_2'), 'no separate QC-gate task on new jobs')
  const pack = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.ok(pack, 'Pack card exists')
  const dependents = flourWorkflow.filter(t => t.dependsOn.includes('packer_box_and_carton'))
  assert.equal(dependents.length, 0, 'nothing depends on the Pack card — it is the terminal step')
})
