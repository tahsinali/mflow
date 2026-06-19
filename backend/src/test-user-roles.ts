import 'dotenv/config'
import assert from 'assert'
import express from 'express'
import http from 'http'
import { ROLES, primaryRole } from './services/roles'
import { makeLocals, hasRole } from './middleware/auth'
import { canEditOwnRoles, canDeactivate } from './routes/users'

function testPrimaryRole() {
  assert.equal(primaryRole(['miller']), 'miller', 'single role')
  assert.equal(primaryRole(['packer', 'supervisor']), 'supervisor', 'supervisor outranks packer')
  assert.equal(primaryRole(['miller', 'plant_manager', 'packer']), 'plant_manager', 'plant_manager wins')
  assert.equal(primaryRole(['siever', 'miller']), 'miller', 'miller outranks siever')
  assert.equal(primaryRole([]), '', 'empty → empty string')
  assert.equal(ROLES.length, 9, 'nine roles')
  console.log('✓ primaryRole + ROLES assertions passed')
}

function testHasRole() {
  // Simulate what requireAuth derives from a decoded token's claims.
  const single = makeLocals({ roles: undefined, role: 'miller' } as any)
  assert.deepEqual(single.roles, ['miller'], 'single-role claim → [role]')
  assert.equal(single.role, 'miller', 'primary = miller')

  const multi = makeLocals({ roles: ['supervisor', 'inventory_manager'], role: 'supervisor' } as any)
  assert.deepEqual(multi.roles, ['supervisor', 'inventory_manager'], 'roles claim passes through')
  assert.equal(multi.role, 'inventory_manager', 'primary by priority (inventory_manager outranks supervisor)')

  const res: any = { locals: { roles: ['supervisor', 'inventory_manager'] } }
  assert.equal(hasRole(res, 'supervisor'), true, 'member 1')
  assert.equal(hasRole(res, 'inventory_manager'), true, 'member 2')
  assert.equal(hasRole(res, 'plant_manager'), false, 'non-member')
  console.log('✓ hasRole + makeLocals assertions passed')
}

// Minimal fake-auth gate matching the production idiom, to prove membership semantics.
function gateProof() {
  const app = express()
  // emulate requireAuth populating locals, then a plant_manager-gated handler
  const mwFor = (roles: string[]) => (req: any, res: any, next: any) => { res.locals.roles = roles; next() }
  const { hasRole } = require('./middleware/auth')
  const handler = (_req: any, res: any) => {
    if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
    res.json({ ok: true })
  }
  app.get('/pm-single', mwFor(['supervisor']), handler)
  app.get('/pm-multi', mwFor(['supervisor', 'plant_manager']), handler)
  return app
}

async function testGate() {
  const server = http.createServer(gateProof()).listen(0)
  const port = (server.address() as any).port
  const get = (p: string) => new Promise<number>((resolve) =>
    http.get(`http://127.0.0.1:${port}${p}`, r => { r.resume(); resolve(r.statusCode!) }))
  assert.equal(await get('/pm-single'), 403, 'supervisor-only → forbidden')
  assert.equal(await get('/pm-multi'), 200, 'supervisor+plant_manager → allowed')
  server.close()
  console.log('✓ membership gate (403 vs 200) assertions passed')
}

function testGuardrails() {
  // Removing plant_manager from your OWN account is blocked; from someone else is fine.
  assert.equal(canEditOwnRoles(true, ['supervisor']), false, 'self losing PM → blocked')
  assert.equal(canEditOwnRoles(true, ['plant_manager', 'miller']), true, 'self keeping PM → ok')
  assert.equal(canEditOwnRoles(false, ['supervisor']), true, 'editing another user → ok')
  // Deactivating your own account is blocked.
  assert.equal(canDeactivate(true), false, 'self deactivate → blocked')
  assert.equal(canDeactivate(false), true, 'deactivate another → ok')
  console.log('✓ user guardrail assertions passed')
}

function testCanDoTask() {
  // canDoTask now takes the caller's role set; dispatch is claimable by packer OR dispatcher.
  const { canDoTask } = require('./routes/tasks')
  assert.equal(canDoTask(['miller'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), false, 'miller can\'t pack')
  assert.equal(canDoTask(['miller', 'packer'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), true, 'miller+packer can pack')
  assert.equal(canDoTask(['packer'], { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' }), true, 'packer can dispatch')
  assert.equal(canDoTask(['siever'], { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' }), false, 'siever can\'t dispatch')
  console.log('✓ canDoTask membership assertions passed')
}

async function main() {
  testPrimaryRole()
  testHasRole()
  await testGate()
  testCanDoTask()
  testGuardrails()
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
