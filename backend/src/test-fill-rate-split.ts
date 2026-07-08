import { test } from 'vitest'
import assert from 'assert'
import { aggregateRates, RateTaskInput } from './services/rateReport'
import { DEFAULT_DURATION_MODEL } from './services/durations'

const NOW = new Date('2026-07-01T06:30:00.000Z')
const today = new Date('2026-07-01T04:00:00Z')

// The machine/manual fill split lives on the Pack card now: each fill method resolves to its own
// benchmark key, so the rate report compares observed vs configured per method.
test('the Pack card splits into machine vs manual rows with distinct observed rates', () => {
  const tasks: RateTaskInput[] = [
    { taskType: 'packer_box_and_carton', unitBasis: 'units', volume: 1000, durationMinutes: 120, completedAt: today, fillMethod: 'machine' },
    { taskType: 'packer_box_and_carton', unitBasis: 'units', volume: 1000, durationMinutes: 120, completedAt: today, fillMethod: 'machine' },
    { taskType: 'packer_box_and_carton', unitBasis: 'units', volume: 1000, durationMinutes: 180, completedAt: today, fillMethod: 'manual' },
    { taskType: 'packer_box_and_carton', unitBasis: 'units', volume: 1000, durationMinutes: 180, completedAt: today, fillMethod: 'manual' },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const rows = rep.windows.find(w => w.key === 'today')!.rows
  const machine = rows.find(r => r.taskType === 'packer_box_and_carton_machine')!
  const manual = rows.find(r => r.taskType === 'packer_box_and_carton')!
  assert.ok(machine, 'machine row present')
  assert.ok(manual, 'manual row present')
  assert.equal(machine.n, 2)
  assert.equal(manual.n, 2)
  assert.equal(machine.observedPerUnit, 0.12) // 240/2000
  assert.equal(manual.observedPerUnit, 0.18)  // 360/2000
  // each row compares against ITS OWN configured benchmark
  assert.equal(machine.configuredPerUnitMinutes, 0.12)
  assert.equal(manual.configuredPerUnitMinutes, 0.18)
})
