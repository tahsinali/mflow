import { test } from 'vitest'
import assert from 'assert'
import { stateCode, gstMode, taxSplit } from './services/gst'

test('gst pure-function assertions', () => {
  assert.equal(stateCode('29AANCR7941R1Z5'), '29')
  assert.equal(stateCode(''), null)
  assert.equal(stateCode(undefined), null)

  assert.equal(gstMode('29AAA', '29BBB'), 'intra')   // same state → intra
  assert.equal(gstMode('07AAA', '29BBB'), 'inter')   // different state → inter
  assert.equal(gstMode(undefined, '29BBB'), 'inter') // missing → treat as inter (safer for tax)

  const intra = taxSplit(1000, 18, 'intra')
  assert.deepEqual(intra, { cgst: 90, sgst: 90, igst: 0 })
  const inter = taxSplit(1000, 18, 'inter')
  assert.deepEqual(inter, { cgst: 0, sgst: 0, igst: 180 })
})
