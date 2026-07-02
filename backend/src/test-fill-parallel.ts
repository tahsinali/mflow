import { test } from 'vitest'
import assert from 'assert'
import { flourWorkflow } from './workflows/flour'

test('in_house fill no longer depends on this job\'s moisture/sieving QC', () => {
  const fill = flourWorkflow.find(t => t.taskType === 'packer_fill_pouches')!
  assert.ok(fill, 'fill task exists')
  assert.ok(!fill.dependsOn.includes('qm_flour_moisture_test'), 'fill must not wait on this job\'s sieving QC')
  // still gated on coding + labels
  assert.ok(fill.dependsOn.includes('packer_code_all_pouches'))
  assert.ok(fill.dependsOn.includes('packer_apply_labels'))
})
