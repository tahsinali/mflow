import { test } from 'vitest'
import assert from 'assert'
import { classifyTask, classifyPoRisk, stateSignature } from './services/poMonitor'
import { startOfTodayIST } from './services/poExpiry'

test('po-monitor: classifyTask, classifyPoRisk, stateSignature', () => {
  const now = new Date('2026-06-18T12:00:00+05:30')
  const sot = startOfTodayIST(now).getTime()
  const day = 864e5

  assert.equal(classifyTask({ status: 'ready', dueDate: new Date(sot - day) }, now), 'overdue')
  assert.equal(classifyTask({ status: 'done', dueDate: new Date(sot - day) }, now), 'on_track', 'done is never overdue')
  assert.equal(classifyTask({ status: 'locked', dueDate: new Date(sot + day) }, now), 'at_risk')
  assert.equal(classifyTask({ status: 'locked', dueDate: new Date(sot + 10 * day) }, now), 'on_track')
  assert.equal(classifyTask({ status: 'ready', dueDate: null }, now), 'on_track')

  assert.equal(classifyPoRisk([{ status: 'ready', dueDate: new Date(sot - day) }], now), 'behind')
  assert.equal(classifyPoRisk([{ status: 'locked', dueDate: new Date(sot + day) }], now), 'at_risk')
  assert.equal(classifyPoRisk([{ status: 'done', dueDate: new Date(sot - day) }], now), 'on_track')

  const t = [{ status: 'ready', dueDate: new Date(sot) }, { status: 'locked', dueDate: new Date(sot + day) }]
  assert.equal(stateSignature(t), stateSignature([...t].reverse()), 'signature order-independent')
  assert.notEqual(
    stateSignature(t),
    stateSignature([{ status: 'done', dueDate: new Date(sot) }, { status: 'locked', dueDate: new Date(sot + day) }]),
    'signature changes when a status changes',
  )
})
