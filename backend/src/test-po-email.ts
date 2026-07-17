import { test, expect } from 'vitest'
import { resolveRecipients, poEmailContent } from './services/email'

// Pure-function coverage for the PO email service — no network, no DB. notifyPoEvent itself hard-
// returns without RESEND_API_KEY (verified by the fact the whole suite runs with email off).

test('resolveRecipients uses only poNotifyEmails, validates, lowercases + de-dupes', () => {
  expect(resolveRecipients({ poNotifyEmails: ['A@x.com', 'a@x.com', 'bad', 'c@x.com'] }))
    .toEqual(['a@x.com', 'c@x.com'])
  // legacy seeded poEmailAddress is deliberately ignored (no hidden recipients)
  expect(resolveRecipients({ poNotifyEmails: [] } as any)).toEqual([])
  expect(resolveRecipients({ poNotifyEmails: ['x@y.com'], poEmailAddress: 'legacy@z.com' } as any)).toEqual(['x@y.com'])
  expect(resolveRecipients(undefined)).toEqual([])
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
