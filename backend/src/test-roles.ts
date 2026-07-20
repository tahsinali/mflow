import { afterAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { ROLES, ROLE_PRIORITY, primaryRole } from './services/roles'
import User from './models/User'

// ROLES, ROLE_PRIORITY and the User.roles enum are three separate hardcoded lists. A role added to
// one and missed in another fails SILENTLY — primaryRole() returns '', which writes an empty `role`
// custom claim and lands the user on the fallback page. These tests turn that into a build failure.

describe('role set stays internally consistent', () => {
  it('every role has a landing/display priority', () => {
    const missing = ROLES.filter(r => !ROLE_PRIORITY.includes(r))
    expect(missing).toEqual([])
  })

  it('priority list invents no roles that are not in the set', () => {
    const extra = ROLE_PRIORITY.filter(r => !(ROLES as readonly string[]).includes(r))
    expect(extra).toEqual([])
  })

  it('the User model enum accepts exactly the declared role set', () => {
    const enumValues = (User.schema.path('roles') as any).options.enum as string[]
    expect([...enumValues].sort()).toEqual([...ROLES].sort())
  })

  it('primaryRole resolves every role to itself, never to empty', () => {
    for (const r of ROLES) expect(primaryRole([r])).toBe(r)
  })

  it('housekeeping is a real, assignable role', () => {
    expect(ROLES).toContain('housekeeping')
    // Lowest precedence: a housekeeper who also packs should land on the packing screen.
    expect(primaryRole(['housekeeping', 'packer'])).toBe('packer')
  })
})

// Mongoose keeps a global model registry across the suite; nothing to tear down, but make the
// no-DB-needed nature of this file explicit.
afterAll(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect()
})
