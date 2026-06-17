import assert from 'assert'
import { computeOnHand, evaluateStatus, severityForStatus, defaultLines, consumptionDeltas } from './services/materials'

// computeOnHand: sum signed deltas per material.
const oh = computeOnHand([
  { materialId: 'a', delta: 1000 },   // receipt
  { materialId: 'a', delta: -200 },   // consumption
  { materialId: 'a', delta: -5 },     // misprint
  { materialId: 'b', delta: 50 },
])
assert.equal(oh.a, 795)
assert.equal(oh.b, 50)

// evaluateStatus: out at/below 0, then red, then amber, else ok.
assert.equal(evaluateStatus(0, 100, 30), 'out')
assert.equal(evaluateStatus(-3, 100, 30), 'out')
assert.equal(evaluateStatus(30, 100, 30), 'red')   // <= red
assert.equal(evaluateStatus(80, 100, 30), 'amber') // <= amber
assert.equal(evaluateStatus(120, 100, 30), 'ok')

// severityForStatus: amber=info, red=warning, out=critical, ok=null.
assert.equal(severityForStatus('amber'), 'info')
assert.equal(severityForStatus('red'), 'warning')
assert.equal(severityForStatus('out'), 'critical')
assert.equal(severityForStatus('ok'), null)

// defaultLines: filter isDefault.
const dl = defaultLines([
  { materialId: 'printed', qty: 1, isDefault: true },
  { materialId: 'blank', qty: 1, isDefault: false },
])
assert.equal(dl.length, 1)
assert.equal(dl[0].materialId, 'printed')

// consumptionDeltas: negative deltas = qtyPerUnit * units, rounded.
const cd = consumptionDeltas([
  { materialId: 'pouch', qtyPerUnit: 1 },
  { materialId: 'frontlabel', qtyPerUnit: 1 },
], 200)
assert.deepEqual(cd, [
  { materialId: 'pouch', delta: -200 },
  { materialId: 'frontlabel', delta: -200 },
])

console.log('✓ materials pure-function assertions passed')
