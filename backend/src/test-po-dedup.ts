import { test } from 'vitest'
import assert from 'assert'
import { pdfHash, dedupAction } from './services/poDedup'

test('po-dedup pure-function assertions', () => {
  // hash is deterministic + sensitive to content
  assert.equal(pdfHash('abc'), pdfHash('abc'))
  assert.notEqual(pdfHash('abc'), pdfHash('abd'))

  // dedup decision
  assert.equal(dedupAction(null, false), 'create')        // nothing matches
  assert.equal(dedupAction('review', false), 'use_existing') // same PO still under review
  assert.equal(dedupAction('created', false), 'block')    // jobs already made → would duplicate
  assert.equal(dedupAction('created', true), 'create')     // explicit override (revised PO)
  assert.equal(dedupAction('review', true), 'create')
})
