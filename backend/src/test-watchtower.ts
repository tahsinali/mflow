// backend/src/test-watchtower.ts
import { test } from 'vitest'
import assert from 'assert'
import {
  projectedRemainingMinutes, bufferHours, classifyJobRisk, bleedingTask,
  constraintStage, staleTasks, watchTowerSignature, assessJob,
  type JobInput, type TaskInput,
} from './services/watchtower'

test('watchtower: buffer-burn risk, bleeding task, constraint, staleness, signature', () => {
  const now = new Date('2026-06-21T12:00:00+05:30')
  const hoursFromNow = (h: number) => new Date(now.getTime() + h * 3600_000)
  const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000)

  const mk = (p: Partial<TaskInput>): TaskInput => ({
    taskType: 't', stage: 'packing', status: 'locked', roleRequired: 'packer',
    dueDate: null, readyAt: null, startedAt: null, completedAt: null, expectedMinutes: 60,
    assignedToName: null, ...p,
  })

  // projectedRemainingMinutes: sums expectedMinutes of not-done critical-path tasks; sieving excluded.
  const job1: JobInput = {
    jobId: 'j1', poNumber: 'PO1', clientName: 'Acme', deliveryDeadline: hoursFromNow(10),
    grainVariety: 'ragi', status: 'in_progress',
    tasks: [
      mk({ taskType: 'miller_milling', stage: 'milling', status: 'done', expectedMinutes: 180 }),
      mk({ taskType: 'siever_sieve_run', stage: 'sieving', status: 'ready', expectedMinutes: 120 }), // excluded (parallel)
      mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'ready', expectedMinutes: 120 }),
      mk({ taskType: 'dispatcher_dispatch', stage: 'dispatch', status: 'locked', expectedMinutes: 60 }),
    ],
  }
  assert.equal(projectedRemainingMinutes(job1), 180, 'remaining = packing 120 + dispatch 60; milling done & sieving parallel excluded')

  // bufferHours = (deadline - now) - remainingHours = 10 - 3 = 7
  assert.equal(Math.round(bufferHours(job1, now)), 7)
  assert.equal(classifyJobRisk(job1, now), 'on_track') // 7h > 4h threshold

  // at_risk: buffer between 0 and 4h
  const job2: JobInput = { ...job1, deliveryDeadline: hoursFromNow(5) } // buffer = 5-3 = 2h
  assert.equal(classifyJobRisk(job2, now), 'at_risk')

  // behind: buffer negative
  const job3: JobInput = { ...job1, deliveryDeadline: hoursFromNow(2) } // buffer = 2-3 = -1h
  assert.equal(classifyJobRisk(job3, now), 'behind')

  // bleedingTask priority: an in_progress task overrunning (>1.5x expected) is the bleed.
  const job4: JobInput = {
    ...job1,
    tasks: [
      mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'in_progress',
           expectedMinutes: 60, startedAt: minsAgo(120) }), // 120 > 60*1.5 → overrun
      mk({ taskType: 'packer_seal_pouches', stage: 'packing', status: 'locked', expectedMinutes: 60 }),
    ],
  }
  assert.equal(bleedingTask(job4, now)?.taskType, 'packer_fill_pouches')

  // bleedingTask priority: overdue outranks overrunning — even when both are present, the overdue task wins.
  const job4b: JobInput = {
    ...job1,
    tasks: [
      mk({ taskType: 'overdue_task', stage: 'packing', status: 'ready',
           dueDate: minsAgo(60) }),                          // not done + dueDate in the past → overdue
      mk({ taskType: 'overrun_task', stage: 'packing', status: 'in_progress',
           expectedMinutes: 60, startedAt: minsAgo(120) }), // 120 > 60*1.5 → overrunning
    ],
  }
  assert.equal(bleedingTask(job4b, now)?.taskType, 'overdue_task', 'overdue beats overrunning in bleedingTask priority')

  // aging ready task is the bleed when nothing overdue/overrunning
  const job5: JobInput = {
    ...job1,
    tasks: [ mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'ready', readyAt: minsAgo(45) }) ],
  }
  assert.equal(bleedingTask(job5, now)?.taskType, 'packer_fill_pouches') // 45 > 30 pickup threshold

  // constraintStage: stage with most waiting (ready+in_progress) tasks across jobs
  const cs = constraintStage([job4, job5], now)
  assert.equal(cs?.stage, 'packing')
  assert.equal(cs?.waiting, 2)

  // staleTasks: in_progress past expectedMinutes*2 with no recent completion
  const stj: JobInput = {
    ...job1,
    tasks: [ mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'in_progress',
                 expectedMinutes: 60, startedAt: minsAgo(130) }) ], // 130 > 60*2
  }
  const st = staleTasks([stj], now)
  assert.equal(st.length, 1)
  assert.equal(st[0].taskType, 'packer_fill_pouches')

  // assessJob shape
  const a = assessJob(job2, now)
  assert.equal(a.riskLevel, 'at_risk')
  assert.equal(a.poNumber, 'PO1')
  assert.ok(a.bufferHours < 4)

  // signature is order-independent + changes with risk
  const sigA = watchTowerSignature([assessJob(job1, now)], [])
  const sigB = watchTowerSignature([assessJob(job3, now)], [])
  assert.notEqual(sigA, sigB, 'signature changes when risk changes')

  // signature is order-independent across multiple jobs
  const assessJ1 = assessJob(job1, now)
  const assessJ3 = assessJob(job3, now)
  assert.equal(
    watchTowerSignature([assessJ1, assessJ3], []),
    watchTowerSignature([assessJ3, assessJ1], []),
    'watchTowerSignature is order-independent across multiple jobs'
  )
})
