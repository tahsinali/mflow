import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ExternalLabTest from './models/ExternalLabTest'
import SystemFlag from './models/SystemFlag'
import User from './models/User'
import { labCoverageForBatch, lapsedProducts, validUntilFrom } from './services/externalLabTests'
import { labTestSweep, LAPSED_FLAG_TYPE } from './services/labTestSweep'
import { emailsForRoles } from './services/roleRecipients'
import { as, makeOrg } from './test/http'

// Independent lab reports: coverage is by PRODUCT + DATE WINDOW, not by lot lineage.

let orgId: string
const qm = () => as({ roles: ['quality_manager'], orgId })
const sup = () => as({ roles: ['supervisor'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const at = (iso: string) => new Date(iso)
const upload = (o: Record<string, unknown> = {}) => qm().post('/api/lab-tests').send({
  lab: 'Eurofins India', testedAt: '2026-06-02', appliesToProducts: ['sharbati'],
  fileUrl: 'https://storage.googleapis.com/lab.pdf', fileName: 'ef.pdf', ...o,
})

test('validity runs three months from the test date', () => {
  expect(validUntilFrom(at('2026-06-02T00:00:00Z')).toISOString().slice(0, 10)).toBe('2026-09-02')
})

test('upload requires a lab, a document, a date and at least one product', async () => {
  expect((await upload({ lab: '' })).body.error).toBe('lab_required')
  expect((await upload({ fileUrl: '' })).body.error).toBe('report_file_required')
  expect((await upload({ testedAt: 'nonsense' })).body.error).toBe('invalid_test_date')
  // A report covering nothing would upload cleanly and then never appear on any trace.
  expect((await upload({ appliesToProducts: [] })).body.error).toBe('products_required')
})

test('a future test date is refused', async () => {
  const next = new Date(Date.now() + 86_400_000).toISOString()
  expect((await upload({ testedAt: next })).body.error).toBe('test_date_in_future')
})

test('a non-storage URL is refused — a report link must not become an SSRF vector', async () => {
  expect((await upload({ fileUrl: 'https://evil.example.com/x.pdf' })).body.error).toBe('report_file_required')
})

test('a report can carry several documents; files[] is stored and files[0] mirrors fileUrl', async () => {
  const res = await upload({
    fileUrl: undefined, fileName: undefined,
    files: [
      { url: 'https://storage.googleapis.com/cert.pdf', name: 'cert.pdf' },
      { url: 'https://storage.googleapis.com/annex.pdf', name: 'annex.pdf' },
    ],
  })
  const t = res.body.test
  expect(t.files.map((f: any) => f.name)).toEqual(['cert.pdf', 'annex.pdf'])
  expect(t.fileUrl).toBe('https://storage.googleapis.com/cert.pdf')   // primary mirrored for legacy readers
  expect(t.fileName).toBe('cert.pdf')
})

test('report files are deduped, unsafe URLs dropped, and the list is capped', async () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ url: `https://storage.googleapis.com/f${i}.pdf`, name: `f${i}` }))
  const res = await upload({
    fileUrl: undefined,
    files: [
      { url: 'https://storage.googleapis.com/dup.pdf', name: 'a' },
      { url: 'https://storage.googleapis.com/dup.pdf', name: 'b' },   // same URL — dropped
      { url: 'https://evil.example.com/x.pdf', name: 'bad' },         // off-host — dropped
      ...many,
    ],
  })
  const urls: string[] = res.body.test.files.map((f: any) => f.url)
  expect(new Set(urls).size).toBe(urls.length)                        // no dupes
  expect(urls).not.toContain('https://evil.example.com/x.pdf')        // no SSRF host
  expect(urls.length).toBeLessThanOrEqual(5)                          // MAX_PHOTOS
})

test('a report whose files are all unsafe is refused', async () => {
  expect((await upload({ fileUrl: undefined, files: [{ url: 'https://evil.example.com/x.pdf' }] })).body.error)
    .toBe('report_file_required')
})

test('a batch made inside the window is covered', async () => {
  await upload()
  const c = await labCoverageForBatch(orgId, 'sharbati', at('2026-07-14'))
  expect(c.covering.length).toBe(1)
  expect(c.covering[0].lab).toBe('Eurofins India')
  expect(c.lapsed).toBeNull()
})

test('coverage is judged at PRODUCTION time — an old batch keeps the report that was current then', async () => {
  await upload()                                            // valid 02 Jun → 02 Sep
  const then = await labCoverageForBatch(orgId, 'sharbati', at('2026-07-14'))
  const later = await labCoverageForBatch(orgId, 'sharbati', at('2026-12-01'))
  expect(then.covering.length).toBe(1)                      // made while valid → still covered
  expect(later.covering.length).toBe(0)                     // made after expiry → not covered
  expect(later.lapsed!.lab).toBe('Eurofins India')
})

test('a batch of an unlisted product is not covered by another product\'s report', async () => {
  await upload({ appliesToProducts: ['sharbati'] })
  const c = await labCoverageForBatch(orgId, 'ragi', at('2026-07-14'))
  expect(c.covering).toEqual([])
  expect(c.lapsed).toBeNull()                               // never tested at all
  expect(c.contactEmail).toBe('team@millstory.in')
})

test('one report can cover several finished goods', async () => {
  await upload({ appliesToProducts: ['sharbati', 'sharbati_premium', 'ragi'] })
  for (const p of ['sharbati', 'sharbati_premium', 'ragi']) {
    expect((await labCoverageForBatch(orgId, p, at('2026-07-14'))).covering.length).toBe(1)
  }
})

test('coverage ignores which lot the batch actually used — it is product-level assurance', async () => {
  await upload({ grainLotId: 'GRN-SH-002' })
  // No lot is passed to the resolver at all; a batch milled from any lot of the product is covered.
  expect((await labCoverageForBatch(orgId, 'sharbati', at('2026-07-14'))).covering.length).toBe(1)
})

test('lapsedProducts reports only products whose LATEST report has expired', async () => {
  await upload({ appliesToProducts: ['sharbati'], testedAt: '2026-01-05' })   // expired
  await upload({ appliesToProducts: ['ragi'], testedAt: new Date(Date.now() - 86_400_000).toISOString() })
  const lapsed = await lapsedProducts(orgId)
  expect(lapsed.map(l => l.productKey)).toEqual(['sharbati'])
})

test('a fresh report supersedes an expired one for the same product', async () => {
  await upload({ testedAt: '2026-01-05' })
  await upload({ testedAt: new Date(Date.now() - 86_400_000).toISOString() })
  expect(await lapsedProducts(orgId)).toEqual([])
})

test('sweep raises one warning flag per lapsed product and does not duplicate on re-run', async () => {
  await upload({ testedAt: '2026-01-05' })
  const first = await labTestSweep(orgId)
  expect(first.flagged).toBe(1)
  const second = await labTestSweep(orgId)
  expect(second.flagged).toBe(0)
  const flags = await SystemFlag.find({ orgId, type: LAPSED_FLAG_TYPE })
  expect(flags.length).toBe(1)
  expect(flags[0].get('severity')).toBe('warning')
  expect(flags[0].get('audience')).toEqual(['quality_manager', 'plant_manager'])
})

test('sweep is silent when every product has a current report', async () => {
  await upload({ testedAt: new Date(Date.now() - 86_400_000).toISOString() })
  const r = await labTestSweep(orgId)
  expect(r.flagged).toBe(0)
  expect(r.lapsed).toEqual([])
})

test('alert recipients are resolved by ROLE, not a fixed list', async () => {
  await User.create({ orgId, firebaseUid: 'u1', email: 'Vedika@MillStory.in', displayName: 'Vedika', roles: ['quality_manager'] })
  await User.create({ orgId, firebaseUid: 'u2', email: 'tahsin@millstory.in', displayName: 'T', roles: ['plant_manager'] })
  await User.create({ orgId, firebaseUid: 'u3', email: 'packer@millstory.in', displayName: 'P', roles: ['packer'] })
  const to = await emailsForRoles(orgId, ['quality_manager', 'plant_manager'])
  expect(to.sort()).toEqual(['tahsin@millstory.in', 'vedika@millstory.in'])   // lowercased, packer excluded
})

test('a user holding both alert roles is not emailed twice', async () => {
  await User.create({ orgId, firebaseUid: 'u1', email: 'v@millstory.in', displayName: 'V', roles: ['quality_manager', 'plant_manager'] })
  expect(await emailsForRoles(orgId, ['quality_manager', 'plant_manager'])).toEqual(['v@millstory.in'])
})

test('lab reports are org-scoped', async () => {
  await upload()
  const other = await makeOrg()
  expect((await labCoverageForBatch(other, 'sharbati', at('2026-07-14'))).covering).toEqual([])
})

test('a supervisor can read reports but not upload or delete them', async () => {
  const created = await upload()
  expect((await sup().get('/api/lab-tests')).status).toBe(200)
  expect((await sup().post('/api/lab-tests').send({ lab: 'x' })).status).toBe(403)
  expect((await sup().delete(`/api/lab-tests/${created.body.test._id}`)).status).toBe(403)
})

test('the list marks expired reports', async () => {
  await upload({ testedAt: '2026-01-05' })
  const res = await qm().get('/api/lab-tests')
  expect(res.body.validityMonths).toBe(3)
  expect(res.body.tests[0].expired).toBe(true)
})

test('deleting a report removes coverage', async () => {
  const created = await upload()
  await qm().delete(`/api/lab-tests/${created.body.test._id}`)
  expect(await ExternalLabTest.countDocuments({ orgId })).toBe(0)
})
