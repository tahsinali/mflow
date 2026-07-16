import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Vendor from './models/Vendor'
import { as, expectDenied, makeOrg } from './test/http'

// Phase 1 AR/AP configuration: per-client terms (client-terms), vendor AP terms, and org-level finance
// defaults + digest recipients. Just the config surfaces — ledger + emails come later.

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('client terms: PM upserts + reads back; validates days + email; others denied', async () => {
  const ok = await pm().put('/api/client-terms').send({ clientGstin: '29AAA', clientName: 'Acme', paymentTermsDays: 15, billingEmail: 'AP@acme.com', sendReminders: true })
  expect(ok.status).toBe(200)
  const list = (await pm().get('/api/client-terms')).body.clients
  const row = list.find((c: any) => c.clientGstin === '29AAA')
  expect(row).toMatchObject({ paymentTermsDays: 15, billingEmail: 'ap@acme.com', sendReminders: true })

  expect((await pm().put('/api/client-terms').send({ clientGstin: '29AAA', paymentTermsDays: 900 })).status).toBe(400)
  expect((await pm().put('/api/client-terms').send({ clientGstin: '29AAA', billingEmail: 'nope' })).status).toBe(400)
  expectDenied(await as({ roles: ['packer'], orgId }).put('/api/client-terms').send({ clientGstin: '29AAA', paymentTermsDays: 7 }))
})

test('vendor AP terms: create with terms, patch terms, validation', async () => {
  const created = await pm().post('/api/materials/vendors').send({ name: 'Rainier', paymentTermsDays: 30, billingEmail: 'pay@rainier.com' })
  expect(created.status).toBe(200)
  const id = created.body.id
  let v = await Vendor.findById(id)
  expect(v!.get('paymentTermsDays')).toBe(30)
  expect(v!.get('billingEmail')).toBe('pay@rainier.com')

  expect((await pm().patch(`/api/materials/vendors/${id}`).send({ paymentTermsDays: 45, sendReminders: true })).status).toBe(200)
  v = await Vendor.findById(id)
  expect(v!.get('paymentTermsDays')).toBe(45)
  expect(v!.get('sendReminders')).toBe(true)

  expect((await pm().patch(`/api/materials/vendors/${id}`).send({ paymentTermsDays: -5 })).status).toBe(400)
  expect((await pm().patch(`/api/materials/vendors/${id}`).send({ billingEmail: 'bad' })).status).toBe(400)
})

test('org finance config: digest recipients + default terms save + read back', async () => {
  const r = await pm().patch('/api/admin/scheduling-config').send({ financeNotifyEmails: ['Fin@millstory.in', 'fin@millstory.in'], defaultReceivableTermsDays: 7, defaultPayableTermsDays: 30 })
  expect(r.status).toBe(200)
  const cfg = (await pm().get('/api/admin/scheduling-config')).body
  expect(cfg.financeNotifyEmails).toEqual(['fin@millstory.in'])
  expect(cfg.defaultReceivableTermsDays).toBe(7)
  expect(cfg.defaultPayableTermsDays).toBe(30)
  expect((await pm().patch('/api/admin/scheduling-config').send({ defaultPayableTermsDays: 400 })).status).toBe(400)
})
