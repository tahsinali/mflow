import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import { resolvePoRecipients, poEmailContent } from './services/email'
import { makeOrg } from './test/http'

// poEmailContent is pure (no network/DB). resolvePoRecipients hits the DB to resolve purchasing roles,
// so those cases seed users. notifyPoEvent itself hard-returns without RESEND_API_KEY.

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('resolvePoRecipients = purchasing roles (live) ∪ poNotifyEmails — active-only, notifyEmail-preferred, deduped', async () => {
  await User.create({ orgId, firebaseUid: 'p1', email: 'tahsin@millstory.in', displayName: 'T', roles: ['plant_manager'] })
  await User.create({ orgId, firebaseUid: 'i1', email: 'inv-login@millstory.in', notifyEmail: 'inventory@millstory.in', displayName: 'I', roles: ['inventory_manager'] })
  await User.create({ orgId, firebaseUid: 'x1', email: 'packer@millstory.in', displayName: 'Pk', roles: ['packer'] })          // not a purchasing role
  await User.create({ orgId, firebaseUid: 'g1', email: 'gone@millstory.in', displayName: 'G', roles: ['ops_manager'], isActive: false }) // departed

  const to = await resolvePoRecipients(orgId, { poNotifyEmails: ['Owner@ext.com', 'tahsin@millstory.in'] })
  // plant_manager + inventory_manager(notifyEmail) roles + the external owner list; packer & inactive
  // ops_manager excluded; tahsin (role AND list) not doubled; all lowercased.
  expect([...to].sort()).toEqual(['inventory@millstory.in', 'owner@ext.com', 'tahsin@millstory.in'])
})

test('resolvePoRecipients falls back to roles-only (empty list) and empty when neither exists', async () => {
  await User.create({ orgId, firebaseUid: 'p1', email: 'pm@millstory.in', displayName: 'T', roles: ['plant_manager'] })
  expect(await resolvePoRecipients(orgId, { poNotifyEmails: [] })).toEqual(['pm@millstory.in'])
  const empty = await makeOrg()
  expect(await resolvePoRecipients(empty, undefined)).toEqual([])
})

test('poEmailContent frames a rejected PO + names raiser and rejecter', () => {
  const c = poEmailContent({
    event: 'rejected', poNumber: 'RM-3', kind: 'raw', vendorName: 'Acme', status: 'rejected',
    raisedByName: 'Sonu', actorName: 'Meena',
    lines: [{ name: 'Wheat', qtyOrdered: 10, unitCost: 20, gstRate: 5 }], grandTotal: 210, url: 'https://x',
  })
  expect(c.subject).toContain('rejected')
  expect(c.html).toContain('was rejected')
  expect(c.html).toContain('Raised by')     // clear label, not a bare "By"
  expect(c.html).toContain('Sonu')          // who raised it
  expect(c.html).toContain('Rejected by')
  expect(c.html).toContain('Meena')         // who rejected it
  expect(c.text).toContain('Raised by: Sonu')
  expect(c.text).toContain('Rejected by: Meena')
  expect(c.html).not.toContain('Received')  // no received column
})

test('poEmailContent names both raiser and approver on approval, with clear labels', () => {
  const c = poEmailContent({
    event: 'approved', poNumber: 'PM-7', kind: 'packing', vendorName: 'Acme', status: 'approved',
    raisedByName: 'Sonu', actorName: 'Tahsin',
    lines: [{ name: 'Pouch', qtyOrdered: 100, unitCost: 2, gstRate: 0 }], grandTotal: 200, url: 'https://x',
  })
  expect(c.html).toContain('Raised by')
  expect(c.html).toContain('Sonu')
  expect(c.html).toContain('Approved by')
  expect(c.html).toContain('Tahsin')
  expect(c.html).not.toContain('>By<')      // the ambiguous bare "By" label is gone
})

test('poEmailContent frames each event + shows the received column only on receipt', () => {
  const base = {
    poNumber: 'CN-1', kind: 'consumable', vendorName: 'PPE Traders', status: 'approved',
    raisedByName: 'Sonu',
    lines: [{ name: 'Hairnet', qtyOrdered: 100, qtyReceived: 60, unitCost: 5, gstRate: 18 }],
    grandTotal: 590, url: 'https://mflow.web.app/consumables',
  }
  const raised = poEmailContent({ ...base, event: 'raised_for_approval', status: 'pending_approval' })
  expect(raised.subject).toContain('raised for approval')
  expect(raised.subject).toContain('CN-1')
  expect(raised.html).toContain('Raised by')        // clear label on the raise email
  expect(raised.html).toContain('Sonu')
  expect(raised.html).not.toContain('Received')

  const received = poEmailContent({ ...base, event: 'received', status: 'partially_received', actorName: 'Vedika' })
  expect(received.subject).toContain('Stock received')
  expect(received.html).toContain('Received by')    // names the receiver
  expect(received.html).toContain('Vedika')
  expect(received.html).toContain('Received')       // received column present
  expect(received.html).toContain('60/100')
  expect(received.text).toContain('Total (incl. GST): ₹590')
})

test('poEmailContent escapes HTML in item + vendor names', () => {
  const c = poEmailContent({
    event: 'approved', poNumber: 'RM-9', kind: 'raw', vendorName: 'A & B <Traders>', status: 'approved',
    lines: [{ name: '<script>', qtyOrdered: 1, unitCost: 1, gstRate: 0 }], grandTotal: 1, url: 'https://x',
  })
  expect(c.html).toContain('A &amp; B &lt;Traders&gt;')
  expect(c.html).toContain('&lt;script&gt;')
  expect(c.html).not.toContain('<script>')
})
