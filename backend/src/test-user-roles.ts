import 'dotenv/config'
import assert from 'assert'
import { ROLES, primaryRole } from './services/roles'
import { makeLocals, hasRole } from './middleware/auth'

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

async function main() {
  testPrimaryRole()
  testHasRole()
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
