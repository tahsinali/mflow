import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import CreditNote from './models/CreditNote'
import { attachNotes } from './services/billingNotes'

// Debit / credit notes per B2B Billing row: joined by dispatch, else invoice number (same client), else the PO.

const G = '29AAACM0000A1Z5'
let orgId: string
let seq = 0
beforeEach(async () => { await connectDB(); orgId = `org-notes-${Date.now()}-${seq++}` })

const row = (o: Record<string, any>) => ({
  rowId: String(seq++), invoiceNo: null, poNumbers: [], clientGstin: G, challanIds: [], importedInvoices: [], ...o,
}) as any
const note = (o: Record<string, any>) => CreditNote.create({ orgId, clientGstin: G, status: 'awaiting_confirmation', ...o })

test('a note joins its row by dispatch, invoice number or PO, and the headline is the furthest it got', async () => {
  const ch = new mongoose.Types.ObjectId()
  const a = row({ invoiceNo: 'MS001291', challanIds: [String(ch)] })
  const b = row({ invoiceNo: 'MS1300', poNumbers: ['MBFPO1'] })
  const c = row({ invoiceNo: 'MS1301', poNumbers: ['MBFPO2'] })
  const d = row({ invoiceNo: 'MS1302', poNumbers: ['MBFPO2'] })
  const e = row({ invoiceNo: 'MS1303' })
  const other = row({ invoiceNo: 'MS1300', clientGstin: '29BBBBB0000B1Z5' })
  await note({ status: 'confirmed', challanId: ch, invoiceNo: 'MS001291', creditNoteNo: 'CN/26-27/0013', debitNote: { number: 'DN1', total: 25 } })
  await note({ debitNote: { number: 'DN2', appliedBills: [{ invoiceNo: 'MS1300', amount: 10 }], poNo: 'MBFPO1' } })
  await note({ status: 'parked', debitNote: { number: 'DN3', poNo: 'mbfpo2' } })
  await note({ status: 'rejected', debitNote: { number: 'DN4', claimedInvoiceNo: 'MS1303' } })
  await attachNotes(orgId, [a, b, c, d, e, other])
  expect(a.noteState).toBe('credit_note')
  expect(a.notes[0]).toMatchObject({ creditNoteNo: 'CN/26-27/0013', via: 'invoice' })
  expect(b.noteState).toBe('awaiting')
  expect(b.notes).toHaveLength(1)                       // matched by invoice — not repeated by PO
  expect([c.noteState, d.noteState]).toEqual(['parked', 'parked'])
  expect(c.notes[0].via).toBe('po')
  expect(e.noteState).toBe('dismissed')
  expect(other.noteState).toBe('none')                   // same invoice number, different client
})
