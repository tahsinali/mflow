import { test } from 'vitest'
import assert from 'assert'
import { aggregateRates, RateTaskInput } from './services/rateReport'
import { DEFAULT_DURATION_MODEL } from './services/durations'

const NOW = new Date('2026-07-01T06:30:00.000Z')
const today = new Date('2026-07-01T04:00:00Z')

test('fill tasks split into machine vs manual rows with distinct observed rates', () => {
  const tasks: RateTaskInput[] = [
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 55, completedAt: today, fillMethod: 'machine' },
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 55, completedAt: today, fillMethod: 'machine' },
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 120, completedAt: today, fillMethod: 'manual' },
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 120, completedAt: today, fillMethod: 'manual' },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const rows = rep.windows.find(w => w.key === 'today')!.rows
  const machine = rows.find(r => r.taskType === 'packer_fill_pouches_machine')!
  const manual = rows.find(r => r.taskType === 'packer_fill_pouches')!
  assert.ok(machine, 'machine fill row present')
  assert.ok(manual, 'manual fill row present')
  assert.equal(machine.n, 2)
  assert.equal(manual.n, 2)
  assert.equal(machine.observedPerUnit, 0.055) // 110/2000
  assert.equal(manual.observedPerUnit, 0.12)   // 240/2000
  // each row compares against ITS OWN configured benchmark
  assert.equal(machine.configuredPerUnitMinutes, 0.04)
  assert.equal(manual.configuredPerUnitMinutes, 0.10)
})
