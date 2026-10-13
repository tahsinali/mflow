import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import Counter from './models/Counter'
import { assignMsInvoiceNo } from './services/challanNumber'

// The mill's invoices run as ONE continuous MS sequence, not per financial year, because that is how
// they are already numbered and how the GST return reads them.
describe('assignMsInvoiceNo', () => {
  beforeAll(async () => { await connectDB() })

  it('starts at the number agreed with the mill, not at 1', async () => {
    const org = await makeOrg()
    expect(await assignMsInvoiceNo(org)).toBe('MS001233')
  })

  it('runs on from there, zero-padded to six', async () => {
    const org = await makeOrg()
    expect(await assignMsInvoiceNo(org)).toBe('MS001233')
    expect(await assignMsInvoiceNo(org)).toBe('MS001234')
    expect(await assignMsInvoiceNo(org)).toBe('MS001235')
  })

  it('never re-floors a counter that is already past the start', async () => {
    const org = await makeOrg()
    await Counter.updateOne({ key: `ms_invoice:${org}` }, { $set: { seq: 9998 } }, { upsert: true })
    expect(await assignMsInvoiceNo(org)).toBe('MS009999')
    expect(await assignMsInvoiceNo(org)).toBe('MS010000')   // widens past the pad rather than truncating
  })

  it('gives every org its own run', async () => {
    const a = await makeOrg(); const b = await makeOrg()
    expect(await assignMsInvoiceNo(a)).toBe('MS001233')
    expect(await assignMsInvoiceNo(b)).toBe('MS001233')
    expect(await assignMsInvoiceNo(a)).toBe('MS001234')
  })

  it('issues a unique number under concurrent calls — two invoices must never share one', async () => {
    const org = await makeOrg()
    const nos = await Promise.all(Array.from({ length: 12 }, () => assignMsInvoiceNo(org)))
    expect(new Set(nos).size).toBe(12)
  })
})
