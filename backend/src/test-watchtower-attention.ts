import { test } from 'vitest'
import assert from 'assert'
import { assessAttention, assessJob, type JobInput, type TaskInput } from './services/watchtower'

const NOW = new Date('2026-07-01T12:00:00.000Z')
const agoMin = (m: number) => new Date(NOW.getTime() - m * 60_000)

function job(tasks: Partial<TaskInput>[]): JobInput {
  return {
    jobId: 'j1', poNumber: 'PO1', clientName: 'Acme', deliveryDeadline: new Date('2026-07-03T00:00:00Z'),
    grainVariety: 'sharbati', status: 'in_progress',
    tasks: tasks.map(t => ({ taskType: t.taskType ?? 'x', stage: t.stage ?? 'packing', status: t.status ?? 'locked',
      roleRequired: 'packer', assignedToName: t.assignedToName ?? null, readyAt: t.readyAt ?? null,
      startedAt: t.startedAt ?? null, expectedMinutes: t.expectedMinutes ?? 60 })),
  }
}

test('attention: ok when frontier ready is fresh and in_progress within expected', () => {
  const r = assessAttention(job([
    { taskType: 'a', status: 'done' },
    { taskType: 'b', status: 'in_progress', startedAt: agoMin(10), expectedMinutes: 60 },
    { taskType: 'c', status: 'ready', readyAt: agoMin(5) },
  ]), NOW)
  assert.equal(r.attentionState, 'ok')
  assert.equal(r.sitting, null)
})

test('attention: idle when a ready frontier task sits past 30m unpicked', () => {
  const r = assessAttention(job([
    { taskType: 'c', status: 'ready', readyAt: agoMin(45) },
  ]), NOW)
  assert.equal(r.attentionState, 'idle')
  assert.equal(r.sitting!.kind, 'idle')
  assert.equal(r.sitting!.taskType, 'c')
  assert.equal(r.sitting!.minutes, 45)
  assert.equal(r.sitting!.owner, null)
})

test('attention: slow when in_progress runs past 1.5x expected', () => {
  const r = assessAttention(job([
    { taskType: 'b', status: 'in_progress', startedAt: agoMin(100), expectedMinutes: 60, assignedToName: 'Ravi' },
  ]), NOW) // 100 > 60*1.5=90
  assert.equal(r.attentionState, 'slow')
  assert.equal(r.sitting!.kind, 'slow')
  assert.equal(r.sitting!.minutes, 100)
  assert.equal(r.sitting!.owner, 'Ravi')
})

test('attention: slow wins over idle when both present', () => {
  const r = assessAttention(job([
    { taskType: 'b', status: 'in_progress', startedAt: agoMin(100), expectedMinutes: 60 },
    { taskType: 'c', status: 'ready', readyAt: agoMin(200) },
  ]), NOW)
  assert.equal(r.attentionState, 'slow')
})

test('attention: picks the longest-sitting frontier task of that kind', () => {
  const r = assessAttention(job([
    { taskType: 'c', status: 'ready', readyAt: agoMin(40) },
    { taskType: 'd', status: 'ready', readyAt: agoMin(90) },
  ]), NOW)
  assert.equal(r.sitting!.taskType, 'd')
  assert.equal(r.sitting!.minutes, 90)
})

test('assessJob: exposes deadline + stage as context, no risk fields', () => {
  const a = assessJob(job([{ taskType: 'c', status: 'ready', readyAt: agoMin(45), stage: 'milling' }]), NOW)
  assert.equal(a.attentionState, 'idle')
  assert.equal(a.currentStage, 'milling')
  assert.ok(a.deliveryDeadline instanceof Date)
  assert.equal((a as any).riskLevel, undefined)
  assert.equal((a as any).bufferHours, undefined)
})

import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { buildWatchTower } from './services/watchtowerData'

test('buildWatchTower: sorts attention jobs first (slow, then idle) longest-sitting first', async () => {
  await connectDB()
  const orgId = 'wt-attn'
  const now = new Date()
  const mk = async (shortId: string, taskType: string, status: string, ageMin: number, exp: number) => {
    const j = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
      status: 'in_progress', shortId, deliveryDeadline: new Date(now.getTime() + 2 * 86_400_000), isTest: false,
      productionMode: 'in_house', createdBy: 'qa' } as any)
    const base: any = { orgId, jobId: j._id, taskType, roleRequired: 'packer', sequence: 1, status, expectedMinutes: exp, stage: 'packing' }
    if (status === 'in_progress') base.startedAt = new Date(now.getTime() - ageMin * 60_000)
    if (status === 'ready') base.readyAt = new Date(now.getTime() - ageMin * 60_000)
    await Task.create(base)
    return j
  }
  await mk('WSLOW', 'packer_seal_pouches', 'in_progress', 120, 60) // slow
  await mk('WIDLE', 'packer_fill_pouches', 'ready', 90, 60)         // idle
  await mk('WOK', 'packer_code_all_pouches', 'ready', 5, 60)        // ok

  const payload = await buildWatchTower(orgId, now)
  const order = payload.threats.map(t => t.attentionState)
  assert.equal(order[0], 'slow')
  assert.equal(order[1], 'idle')
  assert.equal(payload.threats.find(t => t.attentionState === 'ok') !== undefined, true)
})
