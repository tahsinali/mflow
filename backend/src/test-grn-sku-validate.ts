import { test, expect } from 'vitest'
import { editDistance, checkGrnSkus } from './services/grnSkuValidate'

const KNOWN = ['783207', '846391', '951845']
const line = (clientSku: string) => ({ clientSku, receivedQty: 1, batchCode: null, damagedQty: null, rejectedQty: null })

test('editDistance: basic cases', () => {
  expect(editDistance('', '')).toBe(0)
  expect(editDistance('abc', 'abc')).toBe(0)
  expect(editDistance('', 'abc')).toBe(3)
  expect(editDistance('951845', '95-846')).toBe(2)   // the real prod mis-read
})

test('checkGrnSkus: all known → ok, no unknowns', () => {
  const r = checkGrnSkus([line('783207'), line('846391'), line('951845')], KNOWN)
  expect(r.ok).toBe(true)
  expect(r.unknown).toEqual([])
})

test('checkGrnSkus: case-insensitive membership', () => {
  const r = checkGrnSkus([line('sku262279403')], ['SKU262279403'])
  expect(r.ok).toBe(true)
})

test('checkGrnSkus: mis-read SKU flagged with nearest suggestion', () => {
  // BLRPO131050 real case: ordered 951845, GRN parsed "95-846"
  const r = checkGrnSkus([line('95-846')], KNOWN)
  expect(r.ok).toBe(false)
  expect(r.unknown).toHaveLength(1)
  expect(r.unknown[0].clientSku).toBe('95-846')
  expect(r.unknown[0].suggestion).toBe('951845')
})

test('checkGrnSkus: one bad SKU among good ones still flags (per-line, not any-match)', () => {
  // BLRPO131011 real case: 846391/951845 fine, 783207 parsed "78LCL"
  const r = checkGrnSkus([line('78LCL'), line('846391'), line('951845')], KNOWN)
  expect(r.ok).toBe(false)
  expect(r.unknown.map(u => u.clientSku)).toEqual(['78LCL'])
})

test('checkGrnSkus: duplicate unknown SKUs collapse to one entry', () => {
  const r = checkGrnSkus([line('78LCL'), line('78LCL')], KNOWN)
  expect(r.unknown).toHaveLength(1)
})

test('checkGrnSkus: empty known set never blocks (no master data)', () => {
  const r = checkGrnSkus([line('anything')], [])
  expect(r.ok).toBe(true)
  expect(r.unknown).toEqual([])
})
