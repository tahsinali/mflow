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

  // Fulfilment overlay: schedule alone (all tasks done) says on_track, but the ordered quantity may not
  // have shipped. The risk badge must escalate on outstanding quantity relative to the dispatch deadline.
  const allDone = [{ status: 'done', dueDate: new Date(sot - day) }]
  const shortJob = { status: 'completed', packedUnits: 10, shortfallUnits: 305, dispatchState: 'not_dispatched' }
  const shippedJob = { status: 'dispatched', packedUnits: 39, shortfallUnits: 0, dispatchState: 'dispatched' }
  const inProduction = { status: 'in_progress', packedUnits: 0, shortfallUnits: 0, dispatchState: 'not_dispatched' }

  // Past dispatch date + a job still in production (nothing packed yet, nothing shipped) → behind, even
  // if its tasks carry no due date (the schedule signal alone would miss it).
  assert.equal(
    classifyPoRisk([], now, { dispatchTargetDate: new Date(sot - 5 * day), jobs: [inProduction] }), 'behind',
    'past deadline, still in production, nothing shipped → behind')

  // Past dispatch deadline + still-undispatched quantity → behind, even though all tasks are done.
  assert.equal(
    classifyPoRisk(allDone, now, { dispatchTargetDate: new Date(sot - 5 * day), jobs: [shortJob] }), 'behind',
    'past deadline with unshipped quantity → behind')

  // Deadline within 2 days + outstanding quantity → at_risk.
  assert.equal(
    classifyPoRisk(allDone, now, { dispatchTargetDate: new Date(sot + day), jobs: [shortJob] }), 'at_risk',
    'deadline soon with outstanding quantity → at_risk')

  // A short job with no makeup spawned is a stalled order line → at_risk even with a comfortable deadline.
  assert.equal(
    classifyPoRisk(allDone, now, { dispatchTargetDate: new Date(sot + 20 * day), jobs: [shortJob] }), 'at_risk',
    'unfulfilled shortfall, no makeup → at_risk')

  // Short job that HAS spawned its makeup is no longer owing → deadline far → on_track.
  assert.equal(
    classifyPoRisk(allDone, now, { dispatchTargetDate: new Date(sot + 20 * day), jobs: [{ ...shortJob, remainderJobId: 'x', packedUnits: 0, dispatchState: 'dispatched' }] }), 'on_track',
    'makeup spawned, nothing to ship → on_track')

  // Fully dispatched, nothing outstanding → on_track even past the deadline.
  assert.equal(
    classifyPoRisk(allDone, now, { dispatchTargetDate: new Date(sot - 5 * day), jobs: [shippedJob] }), 'on_track',
    'nothing outstanding → on_track regardless of deadline')

  const t = [{ status: 'ready', dueDate: new Date(sot) }, { status: 'locked', dueDate: new Date(sot + day) }]
  assert.equal(stateSignature(t), stateSignature([...t].reverse()), 'signature order-independent')
  assert.notEqual(
    stateSignature(t),
    stateSignature([{ status: 'done', dueDate: new Date(sot) }, { status: 'locked', dueDate: new Date(sot + day) }]),
    'signature changes when a status changes',
  )
})
