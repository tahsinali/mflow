/**
 * Pure-logic checks for geo-fenced attendance — no DB, no network.
 *   npx ts-node src/test-attendance.ts
 *
 * Covers the two things most likely to be silently wrong in production: the fence geometry
 * (a wrong centre or radius turns every honest punch into a review item) and session pairing
 * across midnight (a mill running past 00:00 must not have its shift split across two days).
 */
import {
  haversineM, classifyLocation, punchDecision, pairSessions, localDateKey, localMinutes,
  type AttendanceSettings,
} from './services/attendance'

let pass = 0
let fail = 0
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}

// The real MillStory fence: the mill ENTRY GATE, 200 m.
const S: AttendanceSettings = {
  enabled: true,
  lat: 12.879658, lng: 77.739229,
  radiusM: 200, minAccuracyM: 500,
  shiftStartMinutes: 9 * 60, shiftEndMinutes: 18 * 60,
  arrivalGraceMinutes: 15, otThresholdMinutes: 30,
  enforceRadius: true, requireLocation: false,
  absenceDivisor: 26, otMultiplier: 1.5,
  timezone: 'Asia/Kolkata',
}

console.log('\n── geometry ─────────────────────────────────────────')
{
  const atGate = classifyLocation(S, { lat: 12.879658, lng: 77.739229, accuracyM: 20 })
  check('standing on the gate is inside', atGate.verdict === 'inside' && atGate.distanceM === 0)

  // The Google Maps *place pin* for Nanda Warehouse, ~85 m from the gate.
  const pin = classifyLocation(S, { lat: 12.8789385, lng: 77.7389804, accuracyM: 30 })
  check('the Maps place pin is inside the fence', pin.verdict === 'inside', `distance=${pin.distanceM}m`)
  check('  …and is ~85 m from the gate', pin.distanceM! > 75 && pin.distanceM! < 95, `got ${pin.distanceM}m`)

  // The Maps *camera centre* from the same URL — the classic wrong value to seed a fence with.
  const cam = haversineM(12.8789385, 77.7364055, 12.8789385, 77.7389804)
  check('camera centre is ~279 m from the place pin', cam > 265 && cam < 295, `got ${Math.round(cam)}m`)

  // ~1 km south — unambiguously off site.
  const far = classifyLocation(S, { lat: 12.8705, lng: 77.7392, accuracyM: 20 })
  check('a point ~1 km away is outside', far.verdict === 'outside', `distance=${far.distanceM}m`)

  check('no fix is unknown, never outside',
    classifyLocation(S, { lat: null, lng: null }).verdict === 'unknown')

  // A vague fix must NOT be downgraded to "wasn't here" — this is the rule that keeps a
  // metal-roofed mill from generating a review item for every honest punch.
  const vague = classifyLocation(S, { lat: 12.8705, lng: 77.7392, accuracyM: 900 })
  check('a fix worse than minAccuracyM is unknown, not outside', vague.verdict === 'unknown')

  const noFence = classifyLocation({ ...S, lat: undefined, lng: undefined }, { lat: 12.87, lng: 77.73, accuracyM: 10 })
  check('an unconfigured fence yields unknown (punch still records)', noFence.verdict === 'unknown')
}

console.log('\n── enforcement (who gets refused) ───────────────────')
{
  const at = (lat: number, lng: number, acc: number) => classifyLocation(S, { lat, lng, accuracyM: acc })
  const gate = at(12.879658, 77.739229, 20)
  const away = at(12.8705, 77.7392, 20)                       // ~1 km south
  const noFix = classifyLocation(S, { lat: null, lng: null })

  // enforceRadius ON (the shipped stance from 2026-08-05).
  check('at the gate → allowed', punchDecision(S, gate).allowed)
  check('1 km away → REFUSED', !punchDecision(S, away).allowed)
  check('  …with reason outside_fence', punchDecision(S, away).reason === 'outside_fence')

  // The deliberate loophole: no fix is NOT a refusal by default, because refusing it would lock out
  // a worker whose GPS dies under the mill roof.
  check('no location → still allowed while requireLocation is off', punchDecision(S, noFix).allowed)
  const strict = { ...S, requireLocation: true }
  check('no location → REFUSED once requireLocation is on', !punchDecision(strict, noFix).allowed)
  check('  …with reason location_required', punchDecision(strict, noFix).reason === 'location_required')

  // A vague fix classifies 'unknown', so an honest worker with bad GPS is never refused as "away".
  const vague = at(12.8705, 77.7392, 900)
  check('a vague fix 1 km away is unknown, so NOT refused as outside', punchDecision(S, vague).allowed)

  // The off switch has to actually work — it is the rollback if the floor revolts.
  const permissive = { ...S, enforceRadius: false }
  check('enforceRadius off → 1 km away is allowed again', punchDecision(permissive, away).allowed)
  check('enforceRadius off → the gate is still allowed', punchDecision(permissive, gate).allowed)
}

console.log('\n── local time (Asia/Kolkata, UTC+5:30) ──────────────')
{
  // 19:00 UTC is 00:30 the NEXT day in IST — the classic off-by-one-day bug.
  check('19:00Z maps to the next IST date',
    localDateKey(new Date('2026-08-05T19:00:00Z'), 'Asia/Kolkata') === '2026-08-06',
    localDateKey(new Date('2026-08-05T19:00:00Z'), 'Asia/Kolkata'))
  check('18:00Z is still the same IST date',
    localDateKey(new Date('2026-08-05T18:00:00Z'), 'Asia/Kolkata') === '2026-08-05')
  check('IST midnight is minute 0, not 1440',
    localMinutes(new Date('2026-08-05T18:30:00Z'), 'Asia/Kolkata') === 0,
    String(localMinutes(new Date('2026-08-05T18:30:00Z'), 'Asia/Kolkata')))
  check('09:04 IST is minute 544',
    localMinutes(new Date('2026-08-05T03:34:00Z'), 'Asia/Kolkata') === 544)
}

console.log('\n── session pairing ──────────────────────────────────')
{
  const p = (type: 'in' | 'out', iso: string) => ({ type, at: new Date(iso), verdict: 'inside' })

  const normal = pairSessions([
    p('in', '2026-08-05T03:30:00Z'),   // 09:00 IST
    p('out', '2026-08-05T12:30:00Z'),  // 18:00 IST
  ], 'Asia/Kolkata')
  check('a normal day is one closed session', normal.sessions.length === 1 && !!normal.sessions[0].outAt)
  check('  …attributed to its own date', normal.sessions[0].dateKey === '2026-08-05')

  // Night shift: in 22:00 IST on the 5th, out 06:00 IST on the 6th.
  const night = pairSessions([
    p('in', '2026-08-05T16:30:00Z'),
    p('out', '2026-08-06T00:30:00Z'),
  ], 'Asia/Kolkata')
  check('an overnight shift stays ONE session', night.sessions.length === 1)
  check('  …keyed to the punch-IN date, not the punch-out date',
    night.sessions[0].dateKey === '2026-08-05', night.sessions[0].dateKey)

  const missingOut = pairSessions([p('in', '2026-08-05T03:30:00Z')], 'Asia/Kolkata')
  check('a lone punch-in is an unclosed session', missingOut.sessions.length === 1 && !missingOut.sessions[0].outAt)

  const orphan = pairSessions([p('out', '2026-08-05T12:30:00Z')], 'Asia/Kolkata')
  check('a lone punch-out is an orphan', orphan.orphanOuts.length === 1 && orphan.sessions.length === 0)

  // Forgot to punch out yesterday, punched in again today.
  const doubleIn = pairSessions([
    p('in', '2026-08-04T03:30:00Z'),
    p('in', '2026-08-05T03:30:00Z'),
    p('out', '2026-08-05T12:30:00Z'),
  ], 'Asia/Kolkata')
  check('an in-while-open keeps both sessions', doubleIn.sessions.length === 2)
  check('  …the first stays unclosed (flagged), the second closes',
    !doubleIn.sessions[0].outAt && !!doubleIn.sessions[1].outAt)

  // Split shift — lunch break out and back.
  const split = pairSessions([
    p('in', '2026-08-05T03:30:00Z'), p('out', '2026-08-05T07:30:00Z'),
    p('in', '2026-08-05T08:30:00Z'), p('out', '2026-08-05T12:30:00Z'),
  ], 'Asia/Kolkata')
  const mins = split.sessions.reduce((s, x) => s + (x.outAt!.getTime() - x.inAt.getTime()) / 60000, 0)
  check('a split shift sums to worked time only (8h, break excluded)', mins === 480, `${mins} min`)
}

console.log(`\n${fail === 0 ? '✅' : '❌'}  ${pass} passed, ${fail} failed\n`)
process.exit(fail === 0 ? 0 : 1)
