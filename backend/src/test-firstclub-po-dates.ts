import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ClientTerms from './models/ClientTerms'
import { as, makeOrg } from './test/http'
import { firstClubPoDate } from './services/clientPoDates'

// FirstClub Sales Orders: dispatch target = expiry = the IST day they were created in MFlow + 6 days, 1 PM IST.
const FC = '29AAGCF0834Q1Z4'

describe('FirstClub fixed PO dates', () => {
  beforeAll(async () => { await connectDB() })

  it('is created IST day + 6 at 13:00 IST, across the UTC/IST day boundary', () => {
    expect(firstClubPoDate(new Date('2026-10-14T10:00:00+05:30')).toISOString()).toBe('2026-10-20T07:30:00.000Z')
    // 01:30 IST on the 15th is still the 14th in UTC — the IST day (15th) is what counts.
    expect(firstClubPoDate(new Date('2026-10-15T01:30:00+05:30')).toISOString()).toBe('2026-10-21T07:30:00.000Z')
    // Month rollover.
    expect(firstClubPoDate(new Date('2026-10-28T12:00:00+05:30')).toISOString()).toBe('2026-11-03T07:30:00.000Z')
  })

  it('a manual draft for a FirstClub GSTIN gets both dates; any other client gets none', async () => {
    const o = await makeOrg()
    await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub', channel: 'firstclub' })
    const pm = { roles: ['plant_manager'], orgId: o, uid: 'pm' }
    const fc = await as(pm).post('/api/po/manual').send({ clientName: 'Firstclub', clientGstin: FC })
    expect(fc.status).toBe(200)
    expect(fc.body.dispatchTargetDate).toBeTruthy()
    expect(fc.body.poExpiryDate).toBe(fc.body.dispatchTargetDate)
    expect(fc.body.dispatchTargetDate).toBe(firstClubPoDate(new Date(fc.body.createdAt)).toISOString())
    const other = await as(pm).post('/api/po/manual').send({ clientName: 'Acme', clientGstin: '29AAAAA0000A1Z5' })
    expect(other.body.dispatchTargetDate ?? null).toBeNull()
    expect(other.body.poExpiryDate ?? null).toBeNull()
  })
})
