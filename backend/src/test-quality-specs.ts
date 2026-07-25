import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import QualitySpec from './models/QualitySpec'
import { evaluateReading, evaluateReadings, loadSpecs, isOverride, type LoadedSpec } from './services/qualitySpec'
import { as, makeOrg, makeJob, makeTask } from './test/http'

// Quality specs = the definition of "good" MFlow previously had nowhere except PSD.

let orgId: string
const qm = () => as({ roles: ['quality_manager'], orgId })
const packer = () => as({ roles: ['packer'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const spec = (o: Partial<LoadedSpec> = {}): LoadedSpec =>
  ({ parameter: 'moisture', min: null, max: 13, needsReview: false, ...o })

// ── evaluator ─────────────────────────────────────────────────────────────────────────────────────

test('max-only: under passes, over fails, exactly on the bound passes', () => {
  expect(evaluateReading(spec(), 12.9)).toBe('in')
  expect(evaluateReading(spec(), 13)).toBe('in')      // inclusive
  expect(evaluateReading(spec(), 13.1)).toBe('out')
})

test('min-only and two-sided ranges', () => {
  expect(evaluateReading(spec({ min: 8.5, max: null }), 8.5)).toBe('in')
  expect(evaluateReading(spec({ min: 8.5, max: null }), 8.4)).toBe('out')
  expect(evaluateReading(spec({ min: 10, max: 12 }), 11)).toBe('in')
  expect(evaluateReading(spec({ min: 10, max: 12 }), 9.9)).toBe('out')
  expect(evaluateReading(spec({ min: 10, max: 12 }), 12.1)).toBe('out')
})

test('max: 0 works — the live-insects case', () => {
  const s = spec({ parameter: 'liveInsects', max: 0 })
  expect(evaluateReading(s, 0)).toBe('in')
  expect(evaluateReading(s, 1)).toBe('out')
})

test('a missing reading is no_spec, not a failure', () => {
  expect(evaluateReading(spec(), null)).toBe('no_spec')
  expect(evaluateReading(spec(), '')).toBe('no_spec')
  expect(evaluateReading(spec(), undefined)).toBe('no_spec')
  expect(evaluateReading(spec(), 'abc')).toBe('no_spec')
})

test('an UNREVIEWED spec is never applied — the whole point of copied defaults', () => {
  expect(evaluateReading(spec({ needsReview: true }), 99)).toBe('no_spec')
  expect(evaluateReading(undefined, 99)).toBe('no_spec')
  expect(evaluateReading(spec({ min: null, max: null }), 99)).toBe('no_spec')
})

test('evaluateReadings summarises a completionData bag', () => {
  const specs = [spec(), spec({ parameter: 'ash', max: 0.7 }), spec({ parameter: 'gluten', min: 8.5, max: null })]
  const s = evaluateReadings(specs, { moisture: 12.4, ash: 0.81, gluten: 9.2 })
  expect(s.hasSpecs).toBe(true)
  expect(s.outOfSpec.map(r => r.parameter)).toEqual(['ash'])
  expect(s.results.find(r => r.parameter === 'ash')!.max).toBe(0.7)
})

test('passing while a reading is out of spec is an override', () => {
  const s = evaluateReadings([spec({ parameter: 'ash', max: 0.7 })], { ash: 0.81 })
  expect(isOverride(s, 'pass')).toBe(true)
  expect(isOverride(s, 'fail')).toBe(false)
  const clean = evaluateReadings([spec({ parameter: 'ash', max: 0.7 })], { ash: 0.62 })
  expect(isOverride(clean, 'pass')).toBe(false)
})

test('a spec row for a parameter not in the registry is ignored, not crashed on', () => {
  const s = evaluateReadings([spec({ parameter: 'notAThing', max: 1 })], { notAThing: 5 })
  expect(s.results).toEqual([])
  expect(s.hasSpecs).toBe(false)
})

// ── routes ────────────────────────────────────────────────────────────────────────────────────────

const body = (o: Record<string, unknown> = {}) => ({
  stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'sharbati',
  parameter: 'moisture', max: 13, ...o,
})

test('saving a spec marks it reviewed, so it starts applying', async () => {
  const res = await qm().post('/api/quality/specs').send(body())
  expect(res.status).toBe(200)
  const loaded = await loadSpecs(orgId, 'intermediate_goods', 'sharbati')
  expect(loaded[0]).toMatchObject({ parameter: 'moisture', max: 13, needsReview: false })
  expect(evaluateReading(loaded[0], 13.5)).toBe('out')
})

test('a spec with neither min nor max is rejected — it would silently never apply', async () => {
  const res = await qm().post('/api/quality/specs').send(body({ max: null, min: null }))
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('min_or_max_required')
})

test('min above max is rejected', async () => {
  const res = await qm().post('/api/quality/specs').send(body({ min: 14, max: 13 }))
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('min_above_max')
})

test('a parameter that does not belong to the stage is rejected', async () => {
  // `ash` is an intermediate-goods parameter; it has no meaning at grain inspection.
  const res = await qm().post('/api/quality/specs')
    .send(body({ stage: 'grain_inspection', subjectType: 'raw_material', parameter: 'ash' }))
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('parameter_not_in_stage')
})

test('a floor role can READ specs (forms need limits) but cannot write them', async () => {
  await qm().post('/api/quality/specs').send(body())
  expect((await packer().get('/api/quality/specs?stage=intermediate_goods&subjectRef=sharbati')).status).toBe(200)
  expect((await packer().post('/api/quality/specs').send(body({ max: 99 }))).status).toBe(403)
})

test('copy seeds unreviewed rows that do NOT yet apply, and never clobbers an existing limit', async () => {
  await qm().post('/api/quality/specs').send(body({ parameter: 'moisture', max: 13 }))
  await qm().post('/api/quality/specs').send(body({ parameter: 'ash', max: 0.7 }))
  // Target already has its own moisture limit — copy must leave it alone.
  await qm().post('/api/quality/specs').send(body({ subjectRef: 'ragi', parameter: 'moisture', max: 11 }))

  const res = await qm().post('/api/quality/specs/copy').send({
    stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'ragi',
    fromSubjectRef: 'sharbati', fromLabel: 'Sharbati Atta',
  })
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ copied: 1, skipped: 1 })

  const loaded = await loadSpecs(orgId, 'intermediate_goods', 'ragi')
  const moisture = loaded.find(s => s.parameter === 'moisture')!
  const ash = loaded.find(s => s.parameter === 'ash')!
  expect(moisture.max).toBe(11)                    // untouched
  expect(moisture.needsReview).toBe(false)
  expect(ash.needsReview).toBe(true)               // copied → not applied yet
  expect(evaluateReading(ash, 9.9)).toBe('no_spec')
})

test('copy refuses when the source has no reviewed limits', async () => {
  const res = await qm().post('/api/quality/specs/copy').send({
    stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'ragi', fromSubjectRef: 'nothing',
  })
  expect(res.status).toBe(404)
  expect(res.body.error).toBe('no_reviewed_source')
})

test('specs are org-scoped', async () => {
  await qm().post('/api/quality/specs').send(body())
  const otherOrg = await makeOrg()
  const res = await as({ roles: ['quality_manager'], orgId: otherOrg })
    .get('/api/quality/specs?stage=intermediate_goods&subjectRef=sharbati')
  expect(res.body.specs).toEqual([])
})

test('parameter wording: drafts ship, QM edits override, floor can read', async () => {
  const before = await packer().get('/api/quality/parameters')
  const ash = before.body.parameters.find((p: any) => p.key === 'ash')
  expect(ash.publicLabel).toBe('Mineral (ash) content')
  expect(ash.wordingEdited).toBe(false)

  expect((await packer().post('/api/quality/parameters/ash/wording')
    .send({ publicLabel: 'x', plainMeaning: 'y' })).status).toBe(403)

  await qm().post('/api/quality/parameters/ash/wording')
    .send({ publicLabel: 'Ash content', plainMeaning: 'Mineral residue left after burning a sample.' })
  const after = await qm().get('/api/quality/parameters')
  const ash2 = after.body.parameters.find((p: any) => p.key === 'ash')
  expect(ash2.publicLabel).toBe('Ash content')
  expect(ash2.wordingEdited).toBe(true)
})

test('wording cannot be blanked', async () => {
  const res = await qm().post('/api/quality/parameters/ash/wording').send({ publicLabel: '', plainMeaning: '' })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('wording_required')
})

// ── the enforcement point: passing out of spec needs a written reason ─────────────────────────────

async function moistureTask(variety = 'sharbati') {
  const job = await makeJob(orgId, { grainVariety: variety })
  return makeTask(orgId, {
    jobId: job._id, taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager',
    status: 'in_progress', assignedTo: 'u-quality_manager',
  })
}
const complete = (taskId: string, cd: Record<string, unknown>) =>
  qm().post(`/api/tasks/${taskId}/complete`).send({
    completionData: {
      appearance: 'even', aroma: 'clean', tearability: 'good', mouthfeel: 'soft', taste: 'nutty',
      inspectionPhotos: [], ...cd,
    },
  })

test('all five sensory fields are mandatory — omitting one is rejected', async () => {
  const task = await moistureTask()
  // Send four of the five (taste omitted) — the server must reject regardless of a passing result.
  const res = await qm().post(`/api/tasks/${task._id}/complete`).send({
    completionData: { appearance: 'even', aroma: 'clean', tearability: 'good', mouthfeel: 'soft', result: 'pass' },
  })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('sensory_notes_required')
})

test('passing with a reading OUT of spec is rejected without a justification', async () => {
  await qm().post('/api/quality/specs').send(body({ parameter: 'ash', max: 0.7 }))
  const task = await moistureTask()
  const res = await complete(String(task._id), { ash: 0.81, result: 'pass' })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('override_note_required')
  expect(res.body.outOfSpec[0]).toMatchObject({ parameter: 'ash', value: 0.81, max: 0.7 })
})

test('the same submission succeeds once a reason is given', async () => {
  await qm().post('/api/quality/specs').send(body({ parameter: 'ash', max: 0.7 }))
  const task = await moistureTask()
  const res = await complete(String(task._id), {
    ash: 0.81, result: 'pass', overrideNote: 'Whole-grain lot; sensory clean, customer accepts 0.85.',
  })
  expect(res.status).toBe(200)
})

test('recording a FAIL out of spec needs no justification — that is the normal outcome', async () => {
  await qm().post('/api/quality/specs').send(body({ parameter: 'ash', max: 0.7 }))
  const task = await moistureTask()
  expect((await complete(String(task._id), { ash: 0.81, result: 'fail' })).status).toBe(200)
})

test('an in-spec pass is unaffected', async () => {
  await qm().post('/api/quality/specs').send(body({ parameter: 'ash', max: 0.7 }))
  const task = await moistureTask()
  expect((await complete(String(task._id), { ash: 0.62, result: 'pass' })).status).toBe(200)
})

test('with NO spec recorded the form behaves exactly as before — nothing to violate', async () => {
  const task = await moistureTask()
  expect((await complete(String(task._id), { ash: 99, result: 'pass' })).status).toBe(200)
})

test('an UNREVIEWED copied spec does not block a pass', async () => {
  await qm().post('/api/quality/specs').send(body({ parameter: 'ash', max: 0.7 }))
  await qm().post('/api/quality/specs/copy').send({
    stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'ragi', fromSubjectRef: 'sharbati',
  })
  const task = await moistureTask('ragi')
  expect((await complete(String(task._id), { ash: 0.81, result: 'pass' })).status).toBe(200)
})

test('duplicate (stage, subject, parameter) upserts rather than duplicating', async () => {
  await qm().post('/api/quality/specs').send(body({ max: 13 }))
  await qm().post('/api/quality/specs').send(body({ max: 12 }))
  const rows = await QualitySpec.find({ orgId, subjectRef: 'sharbati', parameter: 'moisture' })
  expect(rows.length).toBe(1)
  expect(rows[0].get('max')).toBe(12)
})
