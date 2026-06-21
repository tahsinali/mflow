import { test } from 'vitest'
import assert from 'assert'
import { workflowFor, flourWorkflow, outsourcedWorkflow, repackWorkflow } from './workflows/flour'

test('workflow selection and repack shape', () => {
  // Mode selects the right template.
  assert.strictEqual(workflowFor('in_house'), flourWorkflow)
  assert.strictEqual(workflowFor('outsourced'), outsourcedWorkflow)
  assert.strictEqual(workflowFor('repack'), repackWorkflow)

  // Repack shape: light receive + incoming QC → carton → dispatch (no mill/sieve/pack-fill).
  assert.deepEqual(
    repackWorkflow.map(t => t.taskType),
    ['inventory_receive_goods', 'qm_incoming_goods_check', 'packer_box_and_carton', 'dispatcher_dispatch'],
  )
  // Carton is rewired to follow the incoming-goods check.
  const carton = repackWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.deepEqual(carton.dependsOn, ['qm_incoming_goods_check'])
})
