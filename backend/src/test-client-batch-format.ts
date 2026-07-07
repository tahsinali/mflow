import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ClientSkuMapping from './models/ClientSkuMapping'
import ClientBatchFormat from './models/ClientBatchFormat'

const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const packer = (org: string) => ({ roles: ['packer'], orgId: org })

describe('client-batch-format config', () => {
  beforeAll(async () => { await connectDB() })

  it('lists known clients defaulting to millstory, upserts a format, and blocks non-managers', async () => {
    const org = await makeOrg()
    await ClientSkuMapping.create({ orgId: org, clientGstin: 'G-FC', clientName: 'FirstClub', clientSku: 'FC1', productLabel: 'Ragi 1kg' })
    await ClientSkuMapping.create({ orgId: org, clientGstin: 'G-NO', clientName: 'NOICE', clientSku: 'N1', productLabel: 'Sharbati 1kg' })

    // GET: both clients surface, default format millstory.
    const list = await as(mgr(org)).get('/api/client-batch-format')
    expect(list.status).toBe(200)
    const byGstin = Object.fromEntries((list.body.clients as any[]).map(c => [c.clientGstin, c]))
    expect(byGstin['G-FC'].format).toBe('millstory')
    expect(byGstin['G-NO'].format).toBe('millstory')

    // A packer cannot edit.
    const forbidden = await as(packer(org)).put('/api/client-batch-format').send({ clientGstin: 'G-NO', format: 'noice' })
    expect(forbidden.status).toBe(403)

    // Manager sets NOICE for the NOICE client; GET reflects it, FirstClub stays millstory.
    const put = await as(mgr(org)).put('/api/client-batch-format').send({ clientGstin: 'G-NO', clientName: 'NOICE', format: 'noice' })
    expect(put.status).toBe(200)
    expect(await ClientBatchFormat.findOne({ orgId: org, clientGstin: 'G-NO' }).then(d => d?.get('format'))).toBe('noice')
    const list2 = await as(mgr(org)).get('/api/client-batch-format')
    const byGstin2 = Object.fromEntries((list2.body.clients as any[]).map(c => [c.clientGstin, c]))
    expect(byGstin2['G-NO'].format).toBe('noice')
    expect(byGstin2['G-FC'].format).toBe('millstory')
  })
})
