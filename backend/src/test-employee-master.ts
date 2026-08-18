import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import { as } from './test/http'

// Attendance & Wages Phase 2 route contract: the employee master (phone/address/bank/wageType) on
// GET/PATCH /users/:id/profile. Plant-manager gated — stricter than the general money gate
// (hasMoneyAccess includes accountant; this does not) because it carries bank details and the
// wageType that steers payroll's daily-vs-monthly branch. See
// docs/superpowers/specs/2026-08-12-attendance-wages-employees-design.md §1.
const ORG = 'org-employee-master'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const accountant = { roles: ['accountant'], orgId: ORG, uid: 'uid-acct' }
const ops = { roles: ['ops_manager'], orgId: ORG, uid: 'uid-ops' }

const mkUser = (over: Record<string, unknown> = {}) =>
  User.create({ orgId: ORG, firebaseUid: `fb-${Math.round(performance.now() * 1000)}-${Math.random()}`, email: 'w@x.in', displayName: 'Worker', roles: ['packer'], ...over })

beforeAll(async () => { await connectDB() })

describe('PATCH /users/:id/profile — employee master allowlist', () => {
  it('is refused to a non-plant-manager (including accountant, which passes the general money gate)', async () => {
    const u = await mkUser()
    expect((await as(ops).patch(`/api/users/${u._id}/profile`).send({ phone: '9990001111' })).status).toBe(403)
    // Deliberately stricter than hasMoneyAccess: an accountant may see rates on Worker Wages but
    // must NOT be able to write bank details / employment-driving fields here.
    expect((await as(accountant).patch(`/api/users/${u._id}/profile`).send({ phone: '9990001111' })).status).toBe(403)
  })

  it('writes only the allowlisted fields — an unlisted field in the body is silently ignored, not applied', async () => {
    const u = await mkUser()
    const res = await as(pm).patch(`/api/users/${u._id}/profile`).send({
      phone: '9998887776',
      wageRate: 55555,            // NOT in the allowlist — dead field, must stay dead
      isActive: false,            // NOT in the allowlist — access flag, owned by /:id/active
      roles: ['plant_manager'],   // NOT in the allowlist — owned by /:id/roles
      displayName: 'Hacked Name', // NOT in the allowlist
    })
    expect(res.status).toBe(200)
    const doc = await User.findById(u._id).lean()
    expect(doc?.phone).toBe('9998887776')
    expect(doc?.wageRate).toBeUndefined()
    expect(doc?.isActive).not.toBe(false)
    expect(doc?.roles).toEqual(['packer'])
    expect(doc?.displayName).toBe('Worker')
  })

  it('wageType round-trips: monthly (default/unset) -> daily -> monthly', async () => {
    const u = await mkUser()
    expect((await User.findById(u._id).lean())?.wageType).toBeUndefined()

    const toDaily = await as(pm).patch(`/api/users/${u._id}/profile`).send({ wageType: 'daily' })
    expect(toDaily.status).toBe(200)
    expect((await User.findById(u._id).lean())?.wageType).toBe('daily')

    const toMonthly = await as(pm).patch(`/api/users/${u._id}/profile`).send({ wageType: 'monthly' })
    expect(toMonthly.status).toBe(200)
    expect((await User.findById(u._id).lean())?.wageType).toBe('monthly')
  })

  it('rejects an invalid wageType', async () => {
    const u = await mkUser()
    const res = await as(pm).patch(`/api/users/${u._id}/profile`).send({ wageType: 'weekly' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_wage_type')
  })

  it('writes bank details (readable via GET /:id/profile) and clears phone/address on empty string', async () => {
    const u = await mkUser({ phone: '1112223334', address: 'Old Address' })
    const patchRes = await as(pm).patch(`/api/users/${u._id}/profile`).send({
      phone: '', address: '',
      bank: { accountNumber: '1234567890', ifsc: 'hdfc0001234', holderName: 'Worker Zero' },
    })
    expect(patchRes.status).toBe(200)
    const doc = await User.findById(u._id).select('+bank.accountNumber +bank.ifsc +bank.holderName').lean() as any
    expect(doc.phone).toBeUndefined()
    expect(doc.address).toBeUndefined()
    expect(doc.bank).toEqual({ accountNumber: '1234567890', ifsc: 'HDFC0001234', holderName: 'Worker Zero' })
  })

  it('updates one bank subfield without clobbering the others when they are omitted from the body', async () => {
    const u = await mkUser({ bank: { accountNumber: '1111111111', ifsc: 'HDFC0001234', holderName: 'Original Holder' } })
    // Only accountNumber sent — ifsc/holderName are OMITTED, not sent as '', so they must survive.
    const res = await as(pm).patch(`/api/users/${u._id}/profile`).send({ bank: { accountNumber: '2222222222' } })
    expect(res.status).toBe(200)
    const doc = await User.findById(u._id).select('+bank.accountNumber +bank.ifsc +bank.holderName').lean() as any
    expect(doc.bank).toEqual({ accountNumber: '2222222222', ifsc: 'HDFC0001234', holderName: 'Original Holder' })
  })

  it('404s a user in another org', async () => {
    const otherOrgUser = await User.create({
      orgId: 'org-employee-master-other', firebaseUid: `fb-other-${Date.now()}`,
      email: 'o@x.in', displayName: 'Other Org Worker', roles: ['packer'],
    })
    const res = await as(pm).patch(`/api/users/${otherOrgUser._id}/profile`).send({ phone: '123' })
    expect(res.status).toBe(404)
  })
})

describe('GET /users/:id/profile — single-employee detail (includes bank)', () => {
  it('is refused to a non-plant-manager (including accountant, which passes the general money gate)', async () => {
    const u = await mkUser()
    expect((await as(ops).get(`/api/users/${u._id}/profile`)).status).toBe(403)
    expect((await as(accountant).get(`/api/users/${u._id}/profile`)).status).toBe(403)
  })

  it('returns bank + phone + address + wageType + employment window for one employee', async () => {
    const u = await mkUser({
      phone: '9876543210', address: '123 Mill Road', wageType: 'daily',
      joinedOn: new Date('2026-01-15'),
      bank: { accountNumber: '5555666677', ifsc: 'SBIN0009876', holderName: 'Full Name' },
    })
    const res = await as(pm).get(`/api/users/${u._id}/profile`)
    expect(res.status).toBe(200)
    expect(res.body.phone).toBe('9876543210')
    expect(res.body.address).toBe('123 Mill Road')
    expect(res.body.wageType).toBe('daily')
    expect(res.body.bank).toEqual({ accountNumber: '5555666677', ifsc: 'SBIN0009876', holderName: 'Full Name' })
    expect(String(res.body.joinedOn).slice(0, 10)).toBe('2026-01-15')
  })
})

describe('GET /users (bulk list) — bank details never ship here', () => {
  it('never includes a bank object or bank values, even for an employee with bank details on file', async () => {
    const u = await mkUser({
      displayName: 'Bank Test Worker',
      bank: { accountNumber: '9999888877', ifsc: 'ICIC0001111', holderName: 'Bank Test Worker' },
    })
    const res = await as(pm).get('/api/users')
    expect(res.status).toBe(200)
    const row = res.body.find((r: any) => r.id === String(u._id))
    expect(row).toBeTruthy()
    expect(row.bank).toBeUndefined()
    expect(JSON.stringify(res.body)).not.toContain('9999888877')
    // phone + wageType DO surface in the list — they're the summary fields the Employees list needs.
    expect(row.phone).toBeDefined()
    expect('wageType' in row).toBe(true)
  })
})
