import { test, expect, vi, beforeEach } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import ClientSkuMapping from './models/ClientSkuMapping'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { promoteBufferedPos, promoteBufferedPosAllOrgs } from './services/inboundPoPromote'
import * as emailModule from './services/email'

// L2 tests for the buffering→create promotion sweep. A run whose window has closed either creates jobs
// (all SKUs confirmed + a delivery date) or is HELD in `review` with an actionable email — never left
// buffering, never silently created from an unconfirmed SKU.

const ORG = 'org-promote'
const PAST = new Date('2026-08-10T05:00:00.000Z')
const NOW = new Date('2026-08-10T07:00:00.000Z')   // > PAST → windows are closed
const FUTURE = new Date('2026-08-10T09:00:00.000Z')

beforeEach(async () => {
  await connectDB()
  await Promise.all([
    Organization.deleteMany({ slug: ORG }),
    PoDraft.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }),
    ClientSkuMapping.deleteMany({ orgId: ORG }),
  ])
  await Organization.create({ name: ORG, slug: ORG, settings: { inboundPo: { enabled: true, address: 'po@x.com', allowedSenders: ['@m.com'], bufferMinutes: 60 }, poNotifyEmails: ['ops@millstory.in'] } })
})

function mapping(clientSku: string, status: 'pending' | 'confirmed') {
  return ClientSkuMapping.create({
    orgId: ORG, clientGstin: 'G1', clientName: 'Moksh', clientSku,
    productLabel: `Label ${clientSku}`, grainVariety: 'ragi', packSizeGrams: 1000,
    packForm: 'pouch', productionMode: 'in_house', status,
    ...(status === 'confirmed' ? { confirmedBy: 'x', confirmedAt: new Date() } : {}),
  })
}
const line = (clientSku: string) => ({
  clientSku, description: `${clientSku} 1kg`, qty: 5, grainVariety: 'ragi',
  productLabel: `Label ${clientSku}`, packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house',
})
function bufferingDraft(overrides: Record<string, unknown> = {}) {
  return PoDraft.create({
    orgId: ORG, source: 'inbound_email', status: 'buffering', bufferUntil: PAST,
    clientName: 'Moksh', clientGstin: 'G1', poNumber: 'MOKSH-1', dispatchTargetDate: new Date('2026-08-12'),
    sourcePos: [{ poNumber: 'MOKSH-1', clientGstin: 'G1', lines: [{ clientSku: 'OK-1', qty: 5 }] }],
    lines: [line('OK-1')], createdBy: 'inbound-email', ...overrides,
  })
}

test('all SKUs confirmed + a date → jobs created, draft → created, "created" email sent', async () => {
  await mapping('OK-1', 'confirmed')
  const draft = await bufferingDraft()
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const r = await promoteBufferedPos(ORG, NOW)
  expect(r.outcomes).toEqual([expect.objectContaining({ result: 'created', created: 1 })])
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('created')
  expect(await ProductionJob.countDocuments({ orgId: ORG })).toBe(1)
  expect(spy.mock.calls[0][1]).toMatch(/created/i)
  spy.mockRestore()
})

test('an unconfirmed (LLM-proposed) SKU → NO jobs, draft → review, "confirm these SKUs" email', async () => {
  await mapping('NEW-1', 'pending')
  const draft = await bufferingDraft({ poNumber: 'MOKSH-9', sourcePos: [{ poNumber: 'MOKSH-9', clientGstin: 'G1', lines: [{ clientSku: 'NEW-1', qty: 5 }] }], lines: [line('NEW-1')] })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const r = await promoteBufferedPos(ORG, NOW)
  expect(r.outcomes).toEqual([expect.objectContaining({ result: 'held_unconfirmed' })])
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('review')
  expect(await ProductionJob.countDocuments({ orgId: ORG })).toBe(0)
  const [, subject, , text] = spy.mock.calls[0]
  expect(subject).toMatch(/unmapped SKUs/i)
  expect(text).toContain('NEW-1')
  spy.mockRestore()
})

test('no delivery date → NO jobs, draft → review, "set a delivery date" email', async () => {
  await mapping('OK-1', 'confirmed')
  const draft = await bufferingDraft({ dispatchTargetDate: undefined })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const r = await promoteBufferedPos(ORG, NOW)
  expect(r.outcomes).toEqual([expect.objectContaining({ result: 'held_no_date' })])
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('review')
  expect(await ProductionJob.countDocuments({ orgId: ORG })).toBe(0)
  expect(spy.mock.calls[0][1]).toMatch(/no delivery date/i)
  spy.mockRestore()
})

test('a run still inside its window is NOT promoted', async () => {
  await mapping('OK-1', 'confirmed')
  const draft = await bufferingDraft({ bufferUntil: FUTURE })
  const r = await promoteBufferedPos(ORG, NOW)
  expect(r.promoted).toBe(0)
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('buffering')
})

test('promoteBufferedPosAllOrgs promotes past-window runs across enabled orgs', async () => {
  await mapping('OK-1', 'confirmed')
  await bufferingDraft()
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out = await promoteBufferedPosAllOrgs(NOW)
  expect(out[ORG]).toEqual({ promoted: 1 })
  expect(await ProductionJob.countDocuments({ orgId: ORG })).toBe(1)
  spy.mockRestore()
})
