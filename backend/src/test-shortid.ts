import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import Counter from './models/Counter'
import { varietyCode, assignShortId } from './services/shortId'

const ORG = 'qa-shortid'
async function main() {
  await connectDB()

  assert.equal(varietyCode('sharbati'), 'SH')
  assert.equal(varietyCode('multigrain'), 'MG')
  assert.equal(varietyCode('mp-wheat'), 'MP')
  assert.equal(varietyCode(null), 'GN')
  assert.equal(varietyCode('kodo-millet'), 'KO')   // unknown -> first two alnum, upper

  const known = ['sharbati','sooji','multigrain','maida','mp-wheat','ragi','bajra','besan','jowar','khapli','wheat','foxtail-millet','barnyard-millet']
  const codes = known.map(varietyCode)
  assert.equal(new Set(codes).size, codes.length, 'known variety codes are unique')

  const day1 = new Date('2026-06-18T12:00:00+05:30')
  const day2 = new Date('2026-06-19T12:00:00+05:30')
  await Counter.deleteMany({ key: { $regex: '^shortid:qa-shortid:' } })

  assert.equal(await assignShortId(ORG, 'sharbati', day1), 'SH-1')
  assert.equal(await assignShortId(ORG, 'sharbati', day1), 'SH-2')
  assert.equal(await assignShortId(ORG, 'ragi', day1), 'RG-1', 'distinct variety -> own counter')
  assert.equal(await assignShortId(ORG, 'sharbati', day2), 'SH-1', 'resets next IST day')
  assert.equal(await assignShortId(ORG, null, day1), 'GN-1', 'null variety -> GN')

  await Counter.deleteMany({ key: { $regex: '^shortid:qa-shortid:' } })
  console.log('test-shortid: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
