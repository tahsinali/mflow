import { test } from 'vitest'
import assert from 'assert'
import { monthLetter, parseBatchDate, noiceBatchCode, millStoryBatchCode, millStoryProductCode, suggestBatchCode } from './services/batchCode'

test('monthLetter maps Jan..Dec to A..L', () => {
  assert.equal(monthLetter(1), 'A')
  assert.equal(monthLetter(6), 'F')  // June
  assert.equal(monthLetter(12), 'L')
  assert.equal(monthLetter(0), '')
  assert.equal(monthLetter(13), '')
})

test('parseBatchDate reads a plain calendar date', () => {
  assert.deepEqual(parseBatchDate('2026-06-27'), { year: 2026, month: 6, day: 27 })
  assert.deepEqual(parseBatchDate('2026-06-27T10:00:00.000Z'), { year: 2026, month: 6, day: 27 })
  assert.equal(parseBatchDate(''), null)
  assert.equal(parseBatchDate(null), null)
})

test('NOICE batch code matches the PDF examples (27 Jun 2026)', () => {
  const d = { year: 2026, month: 6, day: 27 }
  assert.equal(noiceBatchCode(d, '01'), 'RFB27F2601') // Sharbati 400g
  assert.equal(noiceBatchCode(d, '02'), 'RFB27F2602') // Sharbati 1kg
  assert.equal(noiceBatchCode(d, '03'), 'RFB27F2603') // Sharbati 5kg
})

test('NOICE pads day and year to 2 digits', () => {
  assert.equal(noiceBatchCode({ year: 2026, month: 1, day: 5 }, '01'), 'RFB05A2601')
})

test('Mill Story batch code matches the spec example (Ragi milled 10 Mar 2026 -> RGI10C6)', () => {
  assert.equal(millStoryBatchCode({ year: 2026, month: 3, day: 10 }, 'RGI'), 'RGI10C6')
  assert.equal(millStoryBatchCode({ year: 2025, month: 1, day: 5 }, 'SHB'), 'SHB05A5')  // pad day, Jan=A, 2025=5
  assert.equal(millStoryBatchCode({ year: 2030, month: 12, day: 31 }, 'BSN'), 'BSN31L0') // Dec=L, 2030=0
})

test('millStoryProductCode resolves case/space-insensitively; unmapped -> null', () => {
  assert.equal(millStoryProductCode('Ragi'), 'RGI')
  assert.equal(millStoryProductCode('  low gi MULTIGRAIN '), 'LGI')
  assert.equal(millStoryProductCode('2X Protein Atta'), '2XP')
  assert.equal(millStoryProductCode('Nonexistent Product'), null)
  assert.equal(millStoryProductCode(null), null)
  // Resolvable by grain variety (the batch-suggestion route tries grainVariety first) — regression for
  // jowar (map had only 'jowar flour') and khapli (map key was misspelled 'khapali').
  assert.equal(millStoryProductCode('jowar'), 'JWR')
  assert.equal(millStoryProductCode('khapli'), 'KHP')
  // Composite-product variety slugs (grainVariety) resolve to their existing codes.
  assert.equal(millStoryProductCode('2xProteinAtta'), '2XP')
  assert.equal(millStoryProductCode('Sp_Moong_Chilla'), 'SMC')
  assert.equal(millStoryProductCode('mp-wheat'), 'MPW')
})

test('suggestBatchCode: NOICE (packing date) + Mill Story (milling date) both compose; blanks -> null', () => {
  const d = { year: 2026, month: 6, day: 27 }
  assert.equal(suggestBatchCode({ kind: 'noice', skuCode: '01' }, d), 'RFB27F2601')
  assert.equal(suggestBatchCode({ kind: 'millstory', productCode: 'RGI' }, d), 'RGI27F6')
  assert.equal(suggestBatchCode({ kind: 'noice', skuCode: '01' }, null), null)          // date blank
  assert.equal(suggestBatchCode({ kind: 'millstory', productCode: '' }, d), null)        // product unmapped
})
