import { test } from 'vitest'
import assert from 'assert'
import { computeOnHand, evaluateStatus, severityForStatus, defaultLines, consumptionDeltas, flagsForOnHand, expandBomDemand, suggestOrderQty, groupLowByVendor, applyReceipt, categoriesForTask, leftoverDelta, reuseCreditDeltas } from './services/materials'

test('materials pure-function assertions', () => {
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

  // flagsForOnHand: one flag per item whose status is not ok.
  const flags = flagsForOnHand([
    { id: 'x', onHand: 0, amber: 100, red: 30 },   // out -> critical
    { id: 'y', onHand: 25, amber: 100, red: 30 },  // red -> warning
    { id: 'z', onHand: 500, amber: 100, red: 30 }, // ok -> no flag
  ])
  assert.equal(flags.length, 2)
  assert.deepEqual(flags.find((f: any) => f.hasOwnProperty('id')), undefined)
  assert.equal(flags.find(f => f.materialId === 'x')!.severity, 'critical')
  assert.equal(flags.find(f => f.materialId === 'y')!.severity, 'warning')

  // expandBomDemand: total material qty demanded across scheduled jobs (default lines only).
  const demand = expandBomDemand(
    [{ sku: 'ragi-1kg', lines: [
        { materialId: 'pouch', qty: 1, isDefault: true },
        { materialId: 'fl', qty: 1, isDefault: true },
        { materialId: 'blank', qty: 1, isDefault: false }] }],
    [{ sku: 'ragi-1kg', units: 300 }, { sku: 'ragi-1kg', units: 200 }],
  )
  assert.equal(demand.pouch, 500)
  assert.equal(demand.fl, 500)
  assert.equal(demand.blank, undefined)  // non-default ignored

  // suggestOrderQty: 0 if onHand >= par, else ceil((par-onHand)/mult)*mult.
  assert.equal(suggestOrderQty(1000, 300, 1), 700)
  assert.equal(suggestOrderQty(1000, 300, 500), 1000)  // ceil(700/500)=2 -> 1000
  assert.equal(suggestOrderQty(1000, 1200, 100), 0)    // above par
  assert.equal(suggestOrderQty(1000, 1000, 100), 0)
  assert.equal(suggestOrderQty(1000, -5000, 100), 1000) // negative book orders up to par, no more

  // groupLowByVendor: group items by vendorId.
  const g = groupLowByVendor([
    { materialId: 'a', vendorId: 'v1', qty: 700 },
    { materialId: 'b', vendorId: 'v1', qty: 200 },
    { materialId: 'c', vendorId: 'v2', qty: 50 },
  ])
  assert.equal(g.v1.length, 2)
  assert.equal(g.v2.length, 1)

  // applyReceipt: add received qty per line index; status = all lines fully received ? 'closed' (auto-close) : 'partially_received'.
  const partial = applyReceipt(
    [{ qtyOrdered: 1000, qtyReceived: 0 }, { qtyOrdered: 500, qtyReceived: 0 }],
    { 0: 1000, 1: 200 })
  assert.equal(partial.status, 'partially_received')
  assert.equal(partial.lines[0].qtyReceived, 1000)
  assert.equal(partial.lines[1].qtyReceived, 200)

  const full = applyReceipt(
    [{ qtyOrdered: 1000, qtyReceived: 800 }], { 0: 200 })
  assert.equal(full.status, 'closed')
  assert.equal(full.lines[0].qtyReceived, 1000)

  // categoriesForTask: coding consumes labels + printed pouch; fill consumes blank containers
  // (pouch or jar); others none.
  assert.deepEqual(categoriesForTask('packer_code_all_pouches').sort(),
    ['back_label', 'front_label', 'jar_label', 'printed_pouch'])
  assert.deepEqual(categoriesForTask('packer_fill_pouches'), ['blank_pouch', 'jar'])
  assert.deepEqual(categoriesForTask('packer_seal_pouches'), [])
  // W4: the merged Pack card fills too, so it consumes the blank containers (new-graph jobs).
  assert.deepEqual(categoriesForTask('packer_box_and_carton'), ['blank_pouch', 'jar'])

  // leftoverDelta: clamps at 0.
  assert.equal(leftoverDelta(1000, 800), 200)
  assert.equal(leftoverDelta(800, 800), 0)
  assert.equal(leftoverDelta(700, 800), 0)

  // reuseCreditDeltas: positive deltas = qtyPerUnit * units (reverses consumptionDeltas).
  const rc = reuseCreditDeltas(
    [{ materialId: 'front', qtyPerUnit: 1 }, { materialId: 'back', qtyPerUnit: 1 }], 200)
  assert.deepEqual(rc, [{ materialId: 'front', delta: 200 }, { materialId: 'back', delta: 200 }])
})
