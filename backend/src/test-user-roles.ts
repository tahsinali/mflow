import 'dotenv/config'
import assert from 'assert'
import { ROLES, primaryRole } from './services/roles'

function testPrimaryRole() {
  assert.equal(primaryRole(['miller']), 'miller', 'single role')
  assert.equal(primaryRole(['packer', 'supervisor']), 'supervisor', 'supervisor outranks packer')
  assert.equal(primaryRole(['miller', 'plant_manager', 'packer']), 'plant_manager', 'plant_manager wins')
  assert.equal(primaryRole(['siever', 'miller']), 'miller', 'miller outranks siever')
  assert.equal(primaryRole([]), '', 'empty → empty string')
  assert.equal(ROLES.length, 9, 'nine roles')
  console.log('✓ primaryRole + ROLES assertions passed')
}

async function main() {
  testPrimaryRole()
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
