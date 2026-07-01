// backend/src/test-watchtower.ts
import { test } from 'vitest'
import assert from 'assert'
import {
  constraintStage, staleTasks, watchTowerSignature, assessJob,
  type JobInput, type TaskInput,
} from './services/watchtower'

test('watchtower: constraint, staleness, signature (attention-based)', () => {
  const now = new Date('2026-06-21T12:00:00+05:30')
  const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000)

  const mk = (p: Partial<TaskInput>): TaskInput => ({
    taskType: 't', stage: 'packing', status: 'locked', roleRequired: 'packer',
    dueDate: null, readyAt: null, startedAt: null, completedAt: null, expectedMinutes: 60,
    assignedToName: null, ...p,
  })

  const job1: JobInput = {
    jobId: 'j1', poNumber: 'PO1', clientName: 'Acme', deliveryDeadline: new Date('2026-06-22T12:00:00+05:30'),
    grainVariety: 'ragi', status: 'in_progress',
    tasks: [
      mk({ taskType: 'miller_milling', stage: 'milling', status: 'done', expectedMinutes: 180 }),
      mk({ taskType: 'siever_sieve_run', stage: 'sieving', status: 'done', expectedMinutes: 120 }),
    ],
  }

  // an in_progress task overrunning (>1.5x expected) sits on the frontier
  const job4: JobInput = {
    ...job1,
    tasks: [
      mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'in_progress',
           expectedMinutes: 60, startedAt: minsAgo(120) }), // 120 > 60*1.5 → overrun
      mk({ taskType: 'packer_seal_pouches', stage: 'packing', status: 'locked', expectedMinutes: 60 }),
    ],
  }

  // an aging ready task sits on the frontier when nothing is in_progress
  const job5: JobInput = {
    ...job1,
    tasks: [ mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'ready', readyAt: minsAgo(45) }) ], // 45 > 30 pickup threshold
  }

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

  // assessJob shape: attention-based, no risk fields
  const a = assessJob(job5, now)
  assert.equal(a.attentionState, 'idle')
  assert.equal(a.poNumber, 'PO1')
  assert.equal(a.sitting?.taskType, 'packer_fill_pouches')

  // signature changes when attention state changes
  const sigA = watchTowerSignature([assessJob(job1, now)], []) // ok, nothing on frontier
  const sigB = watchTowerSignature([assessJob(job5, now)], []) // idle
  assert.notEqual(sigA, sigB, 'signature changes when attention state changes')

  // signature is order-independent across multiple jobs
  const assessJ1 = assessJob(job1, now)
  const assessJ5 = assessJob(job5, now)
  assert.equal(
    watchTowerSignature([assessJ1, assessJ5], []),
    watchTowerSignature([assessJ5, assessJ1], []),
    'watchTowerSignature is order-independent across multiple jobs'
  )
})
