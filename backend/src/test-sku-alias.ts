import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import ClientSkuMapping from './models/ClientSkuMapping'
import { commitGrn } from './services/grnReceipt'
import { aliasGrnSku, loadSkuAliasIndex, type SkuAliasIndex } from './services/skuAliases'

// A client printing a second code for a product we ship under another (Firstclub's Gud Thekua: SKU2640112108 on the
// dispatch, SKU2650125872 on a GRN) — both mapped to one ourSku — reconciles as received, not short + extra.

const ORG = 'sku-alias-test'
const GSTIN = '36AAGCF0834Q1Z9'

const idx: SkuAliasIndex = new Map([[GSTIN, new Map([
  ['OLD', 'MS-GUD-THEKUA-250G'], ['NEW', 'MS-GUD-THEKUA-250G'],
  ['CHEENI', 'MS-CHEENI-THEKUA-250G'],
  ['DUP1', 'MS-X'], ['DUP2', 'MS-X'], ['DUP3', 'MS-X'],
])]])

test('aliasGrnSku: maps a GRN code to the one dispatched code sharing its ourSku', () => {
  expect(aliasGrnSku(idx, GSTIN, 'NEW', new Set(['OLD', 'CHEENI']))).toBe('OLD')
})

test('aliasGrnSku: leaves a code alone when it is on the dispatch, unmapped, another product, or ambiguous', () => {
  expect(aliasGrnSku(idx, GSTIN, 'NEW', new Set(['NEW', 'OLD']))).toBe('NEW')        // printed code shipped as-is
  expect(aliasGrnSku(idx, GSTIN, 'UNKNOWN', new Set(['OLD']))).toBe('UNKNOWN')       // no mapping
  expect(aliasGrnSku(idx, GSTIN, 'NEW', new Set(['CHEENI']))).toBe('NEW')            // gud is not cheeni
  expect(aliasGrnSku(idx, GSTIN, 'DUP3', new Set(['DUP1', 'DUP2']))).toBe('DUP3')    // two candidates → don't guess
  expect(aliasGrnSku(idx, 'OTHERGSTIN', 'NEW', new Set(['OLD']))).toBe('NEW')        // another client's mappings don't apply
})

test('commitGrn: a GRN printing the alias code reconciles as received', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG }), ClientSkuMapping.deleteMany({ orgId: ORG })])
  await ClientSkuMapping.create([
    { orgId: ORG, clientGstin: GSTIN, clientSku: 'SKU2640112108', ourSku: 'MS-GUD-THEKUA-250G', productLabel: 'Gud Thekua', status: 'confirmed' },
    { orgId: ORG, clientGstin: GSTIN, clientSku: 'SKU2650125872', ourSku: 'MS-GUD-THEKUA-250G', productLabel: 'Gud Thekua', status: 'confirmed' },
  ])
  expect((await loadSkuAliasIndex(ORG, [GSTIN])).get(GSTIN)?.get('SKU2650125872')).toBe('MS-GUD-THEKUA-250G')
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO-242022'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [
      { jobId: new mongoose.Types.ObjectId(), clientSku: 'SKU2640112108', dispatchedUnits: 26, unitSellPrice: 155.57, gstRate: 5 },
      { jobId: new mongoose.Types.ObjectId(), clientSku: 'SKU252911252', dispatchedUnits: 10, unitSellPrice: 71.2, gstRate: 5 },
    ] })
  const r = await commitGrn(ORG, 'PO-242022', GSTIN, { uploadedBy: 'u', fileHash: 'alias-h1', parsedPoNumber: '247508',
    parsedLines: [{ clientSku: 'SKU2650125872', receivedQty: 26 }, { clientSku: 'SKU252911252', receivedQty: 10 }] })
  expect(r.ok).toBe(true)
  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO-242022' }).lean() as any
  expect(gr.status).toBe('reconciled')
  expect(gr.reconciliation.totalValueVariance).toBe(0)
  // the GRN keeps the code the client printed
  expect(gr.grns[0].parsedLines[0].clientSku).toBe('SKU2650125872')
  expect((await Challan.findOne({ orgId: ORG }).lean() as any).status).toBe('reconciled')
})
