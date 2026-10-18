import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ClientTerms from './models/ClientTerms'
import { as, makeOrg } from './test/http'
import { poDatePlusDays, fixedPoDate } from './services/clientPoDates'

// Client "N days after PO date" (Client Setup): dispatch target = expiry = the PO's own date + N, 1 PM IST,
// ALWAYS for a client with N set. The PO date comes from the PDF; MFlow's created IST day is the fallback.
const FC = '29AAGCF0834Q1Z4'

describe('client fixed PO dates', () => {
  beforeAll(async () => { await connectDB() })

  it('MFlow fallback: created IST day + N at 13:00 IST, across the UTC/IST day boundary and month end', () => {
    expect(poDatePlusDays(6, null, new Date('2026-10-14T10:00:00+05:30'))).toEqual({ date: new Date('2026-10-20T07:30:00.000Z'), days: 6, basis: 'mflow_created' })
    // 01:30 IST on the 15th is still the 14th in UTC — the IST day (15th) is what counts.
    expect(poDatePlusDays(6, null, new Date('2026-10-15T01:30:00+05:30')).date.toISOString()).toBe('2026-10-21T07:30:00.000Z')
    expect(poDatePlusDays(6, null, new Date('2026-10-28T12:00:00+05:30')).date.toISOString()).toBe('2026-11-03T07:30:00.000Z')
  })

  it('the PDF date wins over MFlow’s (buffering lag) — unless it is implausibly far off', () => {
    const created = new Date('2026-10-15T09:00:00+05:30')
    expect(poDatePlusDays(3, '2026-10-13', created)).toEqual({ date: new Date('2026-10-16T07:30:00.000Z'), days: 3, basis: 'po_pdf' })
    expect(poDatePlusDays(7, '2025-10-13', created).basis).toBe('mflow_created')   // a misread year
    expect(poDatePlusDays(7, '2026-10-20', created).basis).toBe('mflow_created')   // after it reached us
    // An old PO forwarded a month late keeps its own date — its target is already past, not a fresh week out.
    expect(poDatePlusDays(6, '2026-09-13', created)).toEqual({ date: new Date('2026-09-19T07:30:00.000Z'), days: 6, basis: 'po_pdf' })
  })

  it('a manual draft for a client with N set gets both dates (from MFlow’s day); a client without N gets none', async () => {
    const o = await makeOrg()
    await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub', channel: 'firstclub', dispatchDaysFromPoDate: 6 })
    const pm = { roles: ['plant_manager'], orgId: o, uid: 'pm' }
    const fc = await as(pm).post('/api/po/manual').send({ clientName: 'Firstclub', clientGstin: FC })
    expect(fc.status).toBe(200)
    expect(fc.body.poExpiryDate).toBe(fc.body.dispatchTargetDate)
    expect(fc.body.dispatchTargetDate).toBe(poDatePlusDays(6, null, new Date(fc.body.createdAt)).date.toISOString())
    const other = await as(pm).post('/api/po/manual').send({ clientName: 'Acme', clientGstin: '29AAAAA0000A1Z5' })
    expect(other.body.dispatchTargetDate ?? null).toBeNull()
    expect(await fixedPoDate(o, '29AAAAA0000A1Z5', '2026-10-13', new Date())).toBeNull()
  })

  it('Client Setup saves the days (blank clears; out of range refused)', async () => {
    const o = await makeOrg()
    const pm = { roles: ['plant_manager'], orgId: o, uid: 'pm' }
    expect((await as(pm).put('/api/client-terms').send({ clientGstin: FC, dispatchDaysFromPoDate: 6 })).status).toBe(200)
    expect((await ClientTerms.findOne({ orgId: o, clientGstin: FC }).lean() as any).dispatchDaysFromPoDate).toBe(6)
    expect((await as(pm).put('/api/client-terms').send({ clientGstin: FC, dispatchDaysFromPoDate: '' })).status).toBe(200)
    expect((await ClientTerms.findOne({ orgId: o, clientGstin: FC }).lean() as any).dispatchDaysFromPoDate).toBeNull()
    expect((await as(pm).put('/api/client-terms').send({ clientGstin: FC, dispatchDaysFromPoDate: 61 })).body.error).toBe('invalid_dispatch_days')
  })
})
