import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Counter from './models/Counter'
import { varietyCode, assignShortId, childShortId } from './services/shortId'

const ORG = 'qa-shortid'

test('shortId: varietyCode mapping', async () => {
  assert.equal(varietyCode('sharbati'), 'SH')
  assert.equal(varietyCode('multigrain'), 'MG')
  assert.equal(varietyCode('mp-wheat'), 'MP')
  assert.equal(varietyCode(null), 'GN')
  assert.equal(varietyCode('kodo-millet'), 'KO')   // unknown -> first two alnum, upper

  const known = ['sharbati','sooji','multigrain','maida','mp-wheat','ragi','bajra','besan','jowar','khapli','wheat','foxtail-millet','barnyard-millet']
  const codes = known.map(varietyCode)
  assert.equal(new Set(codes).size, codes.length, 'known variety codes are unique')
})

test('shortId: rolling counter per variety, no time-based reset', async () => {
  await connectDB()
  await Counter.deleteMany({ key: { $regex: '^shortid:qa-shortid:' } })

  const d1 = new Date('2026-06-18T12:00:00+05:30')     // Thursday
  const d2 = new Date('2026-06-19T12:00:00+05:30')     // Friday
  const nextWeek = new Date('2026-06-28T12:00:00+05:30') // following Sunday

  assert.equal(await assignShortId(ORG, 'sharbati', d1), 'SH-1')
  assert.equal(await assignShortId(ORG, 'sharbati', d1), 'SH-2')
  assert.equal(await assignShortId(ORG, 'ragi', d1), 'RG-1', 'distinct variety -> own counter')
  assert.equal(await assignShortId(ORG, 'sharbati', d2), 'SH-3', 'same variety continues')
  assert.equal(await assignShortId(ORG, 'sharbati', nextWeek), 'SH-4', 'NO weekly reset — keeps climbing')
  assert.equal(await assignShortId(ORG, null, d1), 'GN-1', 'null variety -> GN')
})

test('shortId: counter runs 1..99 then wraps back to 1', async () => {
  await connectDB()
  await Counter.deleteMany({ key: 'shortid:qa-wrap:SH' })
  await Counter.findOneAndUpdate({ key: 'shortid:qa-wrap:SH' }, { $set: { seq: 98 } }, { upsert: true })
  assert.equal(await assignShortId('qa-wrap', 'sharbati'), 'SH-99')
  assert.equal(await assignShortId('qa-wrap', 'sharbati'), 'SH-1', 'wraps to 1 after 99 — 98 numbers of gap before reuse')
  assert.equal(await assignShortId('qa-wrap', 'sharbati'), 'SH-2')
})

test('shortId: makeup children suffix the parent — SH-24 -> SH-24a -> SH-24b', () => {
  assert.equal(childShortId('SH-24'), 'SH-24a')
  assert.equal(childShortId('SH-24a'), 'SH-24b')
  assert.equal(childShortId('RG-7'), 'RG-7a', 'variety code (uppercase) is not mistaken for a suffix')
  assert.equal(childShortId('SH-24z'), 'SH-24za', 'past z rolls to za')
})
