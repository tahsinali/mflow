import { test } from 'vitest'
import assert from 'assert'
import { flourWorkflow, blendWorkflow } from './workflows/flour'

test('in_house fill no longer depends on this job\'s moisture/sieving QC', () => {
  const fill = flourWorkflow.find(t => t.taskType === 'packer_fill_pouches')!
  assert.ok(fill, 'fill task exists')
  assert.ok(!fill.dependsOn.includes('qm_flour_moisture_test'), 'fill must not wait on this job\'s sieving QC')
  // still gated on coding + labels
  assert.ok(fill.dependsOn.includes('packer_code_all_pouches'))
  assert.ok(fill.dependsOn.includes('packer_apply_labels'))
})

test('blend fill re-couples to the mix/moisture gate (blend has no shared pool to parallelize against)', () => {
  const blendFill = blendWorkflow.find(t => t.taskType === 'packer_fill_pouches')!
  assert.ok(blendFill, 'blend fill task exists')
  assert.ok(
    blendFill.dependsOn.includes('qm_flour_moisture_test'),
    'blend fill must wait on the moisture gate (which itself depends on blender_blend_mix), or a blend could be filled without ever mixing',
  )
  // still gated on coding + labels, same as in-house
  assert.ok(blendFill.dependsOn.includes('packer_code_all_pouches'))
  assert.ok(blendFill.dependsOn.includes('packer_apply_labels'))

  // The in-house flour fill template must be untouched — proves the re-coupling was done via a
  // spread (new object), not by mutating the shared PACKING_AND_DISPATCH/flourWorkflow task.
  const flourFill = flourWorkflow.find(t => t.taskType === 'packer_fill_pouches')!
  assert.ok(!flourFill.dependsOn.includes('qm_flour_moisture_test'), 'flour fill must stay parallelized (unaffected by the blend fix)')
})
