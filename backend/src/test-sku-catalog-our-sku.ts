import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, expectDenied } from './test/http'

const ORG = 'sku-our-sku'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm' }

describe('our SKU code guard', () => {
  beforeEach(async () => {
    await connectDB()
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'A1', ourSku: 'MS-SHARBATI-1KG', productLabel: 'Sharbati 1kg', status: 'confirmed' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G2', clientSku: 'B1', ourSku: 'MS-SHARBATI-1KG', productLabel: 'Sharbati Atta 1kg', status: 'confirmed' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'P1', ourSku: null, productLabel: 'Pending thing', status: 'pending' })
    await ClientSkuMapping.create({ orgId: 'other-org', clientGstin: 'G1', clientSku: 'Z', ourSku: 'MS-OTHER', productLabel: 'x', status: 'confirmed' })
  })

  it('lists this org’s codes with a label and count; managers only', async () => {
    const r = await as(pm).get('/api/sku-catalog/our-skus')
    expect(r.body).toEqual([{ code: 'MS-SHARBATI-1KG', label: expect.any(String), count: 2 }])
    expectDenied(await as({ roles: ['packer'], orgId: ORG }).get('/api/sku-catalog/our-skus'))
  })

  it('PATCH: an unknown code (typo) is refused; normalised existing code is accepted; newOurSku creates', async () => {
    const id = (await ClientSkuMapping.findOne({ orgId: ORG, clientSku: 'P1' }))!._id
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: 'MS-SHARBATI-1K' })).body.error).toBe('unknown_our_sku')
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: ' ms-sharbati-1kg ' })).status).toBe(200)
    expect((await ClientSkuMapping.findById(id))!.get('ourSku')).toBe('MS-SHARBATI-1KG')
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: 'MS-RAGI-500G', newOurSku: true })).status).toBe(200)
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: 'MS RAGI/500G', newOurSku: true })).body.error).toBe('invalid_our_sku')
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: '' })).status).toBe(200)          // '' still clears
  })

  it('POST: a new house SKU needs newOurSku; reusing an existing code does not', async () => {
    expect((await as(pm).post('/api/sku-catalog').send({ productLabel: 'Ragi 1kg', ourSku: 'MS-RAGI-1KG' })).body.error).toBe('unknown_our_sku')
    const ok = await as(pm).post('/api/sku-catalog').send({ productLabel: 'Ragi 1kg', ourSku: 'ms-ragi-1kg', newOurSku: true })
    expect(ok.body.ourSku).toBe('MS-RAGI-1KG')
    expect(ok.body.clientSku).toBe('MS-RAGI-1KG')
    expect((await as(pm).post('/api/sku-catalog').send({ productLabel: 'Sharbati 1kg', ourSku: 'MS-SHARBATI-1KG', clientName: 'Zepto', clientGstin: 'G9', clientSku: 'Z1' })).status).toBe(200)
  })
})
