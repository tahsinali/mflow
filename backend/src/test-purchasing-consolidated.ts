import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, expectDenied, makeMaterialPo, makeOrg } from './test/http'

const mid = () => new mongoose.Types.ObjectId()

// Contract for the consolidated Raise/Approve PO surfaces:
//  - GET /purchasing/pos    — cross-kind history; ₹ figures gated to the plant manager
//  - GET /purchasing/pending — outstanding-action badges, role-scoped (approve vs receive)

test('GET /purchasing/pos zeroes ₹ figures for non-plant-manager, shows them for plant manager', async () => {
  await connectDB()
  const orgId = await makeOrg()
  await makeMaterialPo(orgId, {
    kind: 'raw', status: 'approved',
    lines: [{ materialId: mid(), qtyOrdered: 100, estUnitCost: 30, gstRate: 0 }],
  })

  const pm = await as({ roles: ['plant_manager'], orgId, uid: 'pm' }).get('/api/purchasing/pos?kind=all')
  assert.equal(pm.status, 200)
  assert.equal(pm.body.money, true)
  assert.equal(pm.body.summary.total, 3000, 'plant manager sees the ₹ total')
  assert.equal(pm.body.rows[0].total, 3000)

  const inv = await as({ roles: ['inventory_manager'], orgId, uid: 'inv' }).get('/api/purchasing/pos?kind=all')
  assert.equal(inv.status, 200)
  assert.equal(inv.body.money, false)
  assert.equal(inv.body.summary.count, 1, 'still sees the PO exists (count preserved)')
  assert.equal(inv.body.summary.total, 0, 'but ₹ total is zeroed')
  assert.equal(inv.body.rows[0].total, 0, 'and per-row ₹ is zeroed')
  assert.equal(inv.body.rows[0].qtyOrdered, 100, 'non-₹ figures like qty remain')
})

test('GET /purchasing/pending scopes buckets to what the caller can act on', async () => {
  await connectDB()
  const orgId = await makeOrg()
  await makeMaterialPo(orgId, { kind: 'raw', status: 'pending_approval', lines: [{ materialId: mid(), qtyOrdered: 10, estUnitCost: 5 }] })
  await makeMaterialPo(orgId, { kind: 'packing', status: 'pending_approval', lines: [{ materialId: mid(), qtyOrdered: 10, estUnitCost: 5 }] })
  await makeMaterialPo(orgId, { kind: 'raw', status: 'approved', lines: [{ materialId: mid(), qtyOrdered: 10, estUnitCost: 5 }] })
  await makeMaterialPo(orgId, { kind: 'consumable', status: 'partially_received', lines: [{ materialId: mid(), qtyOrdered: 10, estUnitCost: 5 }] })
  await makeMaterialPo(orgId, { kind: 'raw', status: 'received', lines: [{ materialId: mid(), qtyOrdered: 10, estUnitCost: 5 }] }) // neither bucket

  // Plant manager: sees approvals AND receipts.
  const pm = await as({ roles: ['plant_manager'], orgId, uid: 'pm' }).get('/api/purchasing/pending')
  assert.equal(pm.status, 200)
  assert.equal(pm.body.canApprove, true)
  assert.equal(pm.body.canReceive, true)
  assert.equal(pm.body.pendingApproval.total, 2)
  assert.equal(pm.body.pendingApproval.byKind.raw, 1)
  assert.equal(pm.body.pendingApproval.byKind.packing, 1)
  assert.equal(pm.body.awaitingReceipt.total, 2, 'approved + partially_received; received excluded')

  // Inventory manager: receives but never approves — approval bucket must be empty.
  const inv = await as({ roles: ['inventory_manager'], orgId, uid: 'inv' }).get('/api/purchasing/pending')
  assert.equal(inv.status, 200)
  assert.equal(inv.body.canApprove, false)
  assert.equal(inv.body.pendingApproval.total, 0, 'non-approver sees no approval queue')
  assert.equal(inv.body.awaitingReceipt.total, 2)

  // Supervisor: raises but neither approves nor receives — both buckets empty.
  const sup = await as({ roles: ['supervisor'], orgId, uid: 'sup' }).get('/api/purchasing/pending')
  assert.equal(sup.status, 200)
  assert.equal(sup.body.canApprove, false)
  assert.equal(sup.body.canReceive, false)
  assert.equal(sup.body.pendingApproval.total, 0)
  assert.equal(sup.body.awaitingReceipt.total, 0)
})

test('purchasing surfaces deny roles with no PO access', async () => {
  await connectDB()
  const orgId = await makeOrg()
  expectDenied(await as({ roles: ['packer'], orgId, uid: 'pk' }).get('/api/purchasing/pos'))
  expectDenied(await as({ roles: ['packer'], orgId, uid: 'pk' }).get('/api/purchasing/pending'))
})
