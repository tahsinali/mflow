import { test } from 'vitest'
import assert from 'assert'
import express from 'express'
import http from 'http'
import { ROLES, primaryRole } from './services/roles'
import { makeLocals, hasRole } from './middleware/auth'
import { canEditOwnRoles, canDeactivate } from './routes/users'
import { canDoTask } from './routes/tasks'

test('user roles: primaryRole, hasRole, makeLocals, gate, canDoTask, guardrails', async () => {
  // primaryRole
  assert.equal(primaryRole(['miller']), 'miller', 'single role')
  assert.equal(primaryRole(['packer', 'supervisor']), 'supervisor', 'supervisor outranks packer')
  assert.equal(primaryRole(['miller', 'plant_manager', 'packer']), 'plant_manager', 'plant_manager wins')
  assert.equal(primaryRole(['siever', 'miller']), 'miller', 'miller outranks siever')
  assert.equal(primaryRole([]), '', 'empty → empty string')
  assert.equal(ROLES.length, 12, 'twelve roles (hr replaced attendance_manager 2026-08-18)')

  // hasRole + makeLocals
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

  // Minimal fake-auth gate matching the production idiom, to prove membership semantics.
  const app = express()
  const mwFor = (roles: string[]) => (req: any, res: any, next: any) => { res.locals.roles = roles; next() }
  const handler = (_req: any, res: any) => {
    if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
    res.json({ ok: true })
  }
  app.get('/pm-single', mwFor(['supervisor']), handler)
  app.get('/pm-multi', mwFor(['supervisor', 'plant_manager']), handler)

  const server = http.createServer(app).listen(0)
  const port = (server.address() as any).port
  const get = (p: string) => new Promise<number>((resolve) =>
    http.get(`http://127.0.0.1:${port}${p}`, r => { r.resume(); resolve(r.statusCode!) }))
  assert.equal(await get('/pm-single'), 403, 'supervisor-only → forbidden')
  assert.equal(await get('/pm-multi'), 200, 'supervisor+plant_manager → allowed')
  server.close()

  // canDoTask (imported at top of file)
  assert.equal(canDoTask(['miller'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), false, 'miller can\'t pack')
  assert.equal(canDoTask(['miller', 'packer'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), true, 'miller+packer can pack')
  assert.equal(canDoTask(['supervisor'], { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' }), true, 'supervisor can dispatch')
  assert.equal(canDoTask(['packer'], { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' }), false, 'packer can no longer dispatch (role retired)')
  assert.equal(canDoTask(['siever'], { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' }), false, 'siever can\'t dispatch')

  // guardrails
  assert.equal(canEditOwnRoles(true, ['supervisor']), false, 'self losing PM → blocked')
  assert.equal(canEditOwnRoles(true, ['plant_manager', 'miller']), true, 'self keeping PM → ok')
  assert.equal(canEditOwnRoles(false, ['supervisor']), true, 'editing another user → ok')
  assert.equal(canDeactivate(true), false, 'self deactivate → blocked')
  assert.equal(canDeactivate(false), true, 'deactivate another → ok')
})
