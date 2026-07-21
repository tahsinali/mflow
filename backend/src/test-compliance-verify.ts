import { describe, expect, it } from 'vitest'
import { verifierRoleFor } from './services/complianceVerify'

// The ladder is keyed off the performer's PRIMARY role so one rule serves scheduled work and
// incidents alike. It must terminate: plant_manager has nobody above them.
describe('verifierRoleFor', () => {
  it('sends floor work to a supervisor', () => {
    expect(verifierRoleFor(['packer'])).toBe('supervisor')
    expect(verifierRoleFor(['housekeeping'])).toBe('supervisor')
    expect(verifierRoleFor(['miller'])).toBe('supervisor')
    expect(verifierRoleFor(['siever'])).toBe('supervisor')
    expect(verifierRoleFor(['inventory_manager'])).toBe('supervisor')
  })

  it('escalates a supervisor to the ops manager', () => {
    expect(verifierRoleFor(['supervisor'])).toBe('ops_manager')
  })

  it('escalates the ops manager to the plant manager', () => {
    expect(verifierRoleFor(['ops_manager'])).toBe('plant_manager')
  })

  it('terminates at plant manager — nobody is above them', () => {
    expect(verifierRoleFor(['plant_manager'])).toBe('')
  })

  it('sends the quality manager to the ops manager', () => {
    expect(verifierRoleFor(['quality_manager'])).toBe('ops_manager')
  })

  it('uses the HIGHEST role held, so a packer who is also a supervisor escalates', () => {
    expect(verifierRoleFor(['packer', 'supervisor'])).toBe('ops_manager')
  })

  it('terminates on an empty or unknown role rather than guessing', () => {
    expect(verifierRoleFor([])).toBe('')
    expect(verifierRoleFor(['not_a_role'])).toBe('')
  })
})
