import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import { findCutShortSkus, isCutShort, joinSkuCell, repairCutShortSkus } from './services/poSkuWrap'

// FirstClub POs of Dec 2026: "SKU26401121" with "13" printed under it was read as a new SKU.
const ORG = 'po-sku-wrap', BLR = '29AAGCF0834Q1Z4', HYD = '36AAGCF0834Q1Z9'
const CHILLI = 'SKU2640112113', MORINGA = 'SKU2640112112'
const ln = (clientSku: string, description: string) => ({ clientSku, description, qty: 10, unitPrice: 43.92, gstRate: 5 })

test('joinSkuCell joins a wrapped cell and leaves everything else alone', () => {
  expect(joinSkuCell('SKU26401121', ['SKU26401121', '13'])).toBe(CHILLI)
  expect(joinSkuCell('SKU264011213', ['SKU26401121', '13'])).toBe(CHILLI)   // tail joined but a digit lost
  expect(joinSkuCell(CHILLI, ['SKU26401121', '13'])).toBe(CHILLI)
  expect(joinSkuCell('SKU252911252', ['SKU252911252'])).toBe('SKU252911252')
  expect(joinSkuCell('SKU252911252', undefined)).toBe('SKU252911252')
  expect(joinSkuCell('SKU252911252', ['SKU252911252', '11010000'])).toBe('SKU252911252')   // HSN column caught
  expect(joinSkuCell('783207', ['783207', '11'])).toBe('783207')
})

test('isCutShort covers every misread seen, and not a different code of the same length', () => {
  for (const [bad, good] of [['SKU26401121', CHILLI], ['SKU264011213', CHILLI], ['SKU264011211', MORINGA], ['SKU264011210', 'SKU2640112107'],
    ['SKU265012587', 'SKU2650125872'], ['SKU26501258', 'SKU2650125872'], ['SKU26511261', 'SKU2651126152']]) expect(isCutShort(bad, good)).toBe(true)
  expect(isCutShort(MORINGA, CHILLI)).toBe(false)
  expect(isCutShort('783207', '7832071')).toBe(false)
})

test('the description picks between codes sharing a prefix; no match or two matches leaves the code as read', () => {
  const known = new Map([[CHILLI, new Set(['millstorychillipowder100g'])], [MORINGA, new Set(['millstorymoringasattudrinkmix200g'])]])
  expect(findCutShortSkus([ln('SKU26401121', 'Mill Story Chilli Powder 100 g')], known)).toEqual([{ line: 0, from: 'SKU26401121', to: CHILLI }])
  expect(findCutShortSkus([ln('SKU26401121', 'Mill Story New Thing 100 g')], known)).toEqual([])
  known.get(MORINGA)!.add('millstorychillipowder100g')
  expect(findCutShortSkus([ln('SKU26401121', 'Mill Story Chilli Powder 100 g')], known)).toEqual([])
})

beforeEach(async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ClientSkuMapping.deleteMany({ orgId: ORG })])
})

test('repairs from the same client\'s other GSTIN, confirmed codes only', async () => {
  const map = (clientSku: string, status: 'confirmed' | 'pending') => ({ orgId: ORG, clientGstin: BLR, clientSku, productLabel: 'x', status })
  await ClientSkuMapping.create([map(CHILLI, 'confirmed'), map(MORINGA, 'pending')])
  await PoDraft.create({ orgId: ORG, poNumber: 'P1', clientGstin: BLR, createdBy: 't', lines: [], sourcePos: [{ poNumber: 'P1', clientGstin: BLR,
    lines: [ln(CHILLI, 'Mill Story Chilli Powder 100 g'), ln(MORINGA, 'Mill Story Moringa Sattu Drink Mix 200 g')] }] })
  const lines = [ln('SKU26401121', 'Mill Story Chilli Powder 100g'), ln('SKU264011211', 'Mill Story Moringa Sattu Drink Mix 200 g'), ln(CHILLI, 'Mill Story Chilli Powder 100 g')]
  await repairCutShortSkus(ORG, HYD, lines)
  expect(lines.map(l => l.clientSku)).toEqual([CHILLI, 'SKU264011211', CHILLI])
  // Two products cut to the SAME code: each line is judged on its own description.
  await ClientSkuMapping.updateOne({ orgId: ORG, clientSku: MORINGA }, { status: 'confirmed' })
  const same = [ln('SKU26401121', 'Mill Story Chilli Powder 100 g'), ln('SKU26401121', 'Mill Story Moringa Sattu Drink Mix 200 g'), ln('SKU26401121', 'Mill Story New Thing')]
  await repairCutShortSkus(ORG, HYD, same)
  expect(same.map(l => l.clientSku)).toEqual([CHILLI, MORINGA, 'SKU26401121'])
  const other = [ln('SKU26401121', 'Mill Story Chilli Powder 100 g')]
  expect(await repairCutShortSkus(ORG, '29AAACZ8867B1ZW', other)).toEqual([])
})
