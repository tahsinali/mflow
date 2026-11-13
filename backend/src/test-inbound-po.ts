import { test, expect, vi } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import PoDraft from './models/PoDraft'
import ClientTerms from './models/ClientTerms'
import { resolveInboundPoOrg, processInboundPo } from './services/inboundPo'
import * as emailModule from './services/email'
import type { ParsedPo } from './services/poParse'
import { flagUnverifiedPrices } from './services/poParse'

// L2 tests for inbound-email PO ingestion: an auto-forwarded client PO is parsed and HELD in a
// buffering run so same-client/same-day POs group into one draft before jobs are created. Nothing is
// ever created from a guess here (this service only populates drafts) and nothing is silently dropped.

const B64 = 'JVBERi0xLjQK-inbound-po-fake'
const NOW = new Date('2026-08-10T06:00:00.000Z')   // fixed clock so bufferUntil is deterministic

function po(overrides: Partial<ParsedPo> = {}): ParsedPo {
  return {
    poNumber: 'MOKSH-1', clientName: 'Moksh', clientGstin: 'GMOK', dispatchDate: '2026-08-12', expiryDate: null,
    lines: [{ clientSku: 'ATTA-1KG', description: 'Sharbati Atta 1kg', qty: 10, hsn: null, unitPrice: 50, gstRate: 5 }],
    ...overrides,
  }
}
const deps = (parsed: ParsedPo) => ({ fetchPdf: async () => ({ filename: 'po.pdf', base64: B64 }), parsePdf: async () => parsed })

// One inbound-PO-enabled org (slug 'P') whose PO mailbox is po@in.millstory.in, trusting @moksh.com.
async function seedOrgP() {
  await Organization.deleteMany({})
  await PoDraft.deleteMany({ orgId: 'P' })
  await Organization.create({
    name: 'P', slug: 'P',
    settings: { inboundPo: { enabled: true, address: 'po@in.millstory.in', allowedSenders: ['@moksh.com'], bufferMinutes: 60 }, poNotifyEmails: [] },
  })
}
const from = 'Ops <ops@moksh.com>'
const to = ['po@in.millstory.in']

// ---- org resolution ----------------------------------------------------------------------------

test('resolveInboundPoOrg maps the PO address (with plus-tag/case) to the org; disabled/unknown → null', async () => {
  await connectDB(); await seedOrgP()
  expect((await resolveInboundPoOrg(['po@in.millstory.in']))?.orgId).toBe('P')
  expect((await resolveInboundPoOrg(['PO+moksh@in.millstory.in']))?.orgId).toBe('P')
  expect(await resolveInboundPoOrg(['grn@in.millstory.in'])).toBeNull()
  await Organization.updateOne({ slug: 'P' }, { $set: { 'settings.inboundPo.enabled': false } })
  expect(await resolveInboundPoOrg(['po@in.millstory.in'])).toBeNull()
})

// ---- buffering + grouping ----------------------------------------------------------------------

test('a good dated PO is held in a buffering run (window = firstPO + bufferMinutes)', async () => {
  await connectDB(); await seedOrgP()
  const out = await processInboundPo({ emailId: 'e1', from, to, subject: 'PO' }, deps(po()), NOW)
  expect(out).toMatchObject({ status: 'buffered', poNumber: 'MOKSH-1' })
  const draft = await PoDraft.findById(out.draftId).lean() as any
  expect(draft.status).toBe('buffering')
  expect(draft.source).toBe('inbound_email')
  expect(new Date(draft.bufferUntil).getTime()).toBe(NOW.getTime() + 60 * 60_000)
  expect(draft.dispatchTargetDate).toBeTruthy()
  expect(draft.sourcePos).toHaveLength(1)
  expect(draft.lines).toHaveLength(1)
})

test('when the PO carries its own expiry date, dispatchTargetDate is one day before it — NOT the raw parsed dispatch date (FirstClub\'s bad habit of printing dispatchDate = release date)', async () => {
  await connectDB(); await seedOrgP()
  const out = await processInboundPo({ emailId: 'e1', from, to },
    deps(po({ dispatchDate: '2026-08-12', expiryDate: '2026-08-20' })), NOW)
  expect(out.status).toBe('buffered')
  const draft = await PoDraft.findById(out.draftId).lean() as any
  const target = new Date(draft.dispatchTargetDate)
  // One IST day before the expiry date, not the (deliberately much earlier) raw dispatch date.
  expect(target.toISOString().slice(0, 10)).toBe('2026-08-19')
  expect(new Date(draft.poExpiryDate).toISOString().slice(0, 10)).toBe('2026-08-20')
})

test('client with "6 days after PO date" (Client Setup): dispatch target = expiry = received IST day + 6 when the PO shows no date, ignoring the printed dates', async () => {
  await connectDB(); await seedOrgP()
  await ClientTerms.deleteMany({ orgId: 'P' })
  await ClientTerms.create({ orgId: 'P', clientGstin: 'GFC', clientName: 'Firstclub', channel: 'firstclub', dispatchDaysFromPoDate: 6 })
  const out = await processInboundPo({ emailId: 'e1', from, to },
    deps(po({ clientGstin: 'GFC', clientName: 'Firstclub', dispatchDate: '2026-08-10', expiryDate: '2026-09-10' })), NOW)
  expect(out.status).toBe('buffered')
  const draft = await PoDraft.findById(out.draftId).lean() as any
  // NOW = 2026-08-10 11:30 IST → 2026-08-16, 1 PM IST, for both dates.
  expect(new Date(draft.dispatchTargetDate).toISOString()).toBe('2026-08-16T07:30:00.000Z')
  expect(new Date(draft.poExpiryDate).toISOString()).toBe('2026-08-16T07:30:00.000Z')
  await ClientTerms.deleteMany({ orgId: 'P' })
})

test('the PO date printed on the PDF is the base, not when MFlow received it (buffering lag)', async () => {
  await connectDB(); await seedOrgP()
  await ClientTerms.deleteMany({ orgId: 'P' })
  await ClientTerms.create({ orgId: 'P', clientGstin: 'GSW', clientName: 'Swiggy', dispatchDaysFromPoDate: 3 })
  const out = await processInboundPo({ emailId: 'e1', from, to },
    deps(po({ clientGstin: 'GSW', clientName: 'Swiggy', poDate: '2026-08-08', dispatchDate: '2026-08-20', expiryDate: '2026-09-10' })), NOW)
  const draft = await PoDraft.findById(out.draftId).lean() as any
  // PO dated 8 Aug (received 10 Aug) → 8 + 3 = 11 Aug, 1 PM IST.
  expect(new Date(draft.dispatchTargetDate).toISOString()).toBe('2026-08-11T07:30:00.000Z')
  expect(draft.parsedPoDate).toBe('2026-08-08')
  expect(draft.sourcePos[0].parsedPoDate).toBe('2026-08-08')
  await ClientTerms.deleteMany({ orgId: 'P' })
})

test('a client without a rule (channel tag alone) keeps the parsed dates', async () => {
  await connectDB(); await seedOrgP()
  await ClientTerms.deleteMany({ orgId: 'P' })
  await ClientTerms.create({ orgId: 'P', clientGstin: 'GFC', clientName: 'Firstclub', channel: 'firstclub' })
  const out = await processInboundPo({ emailId: 'e1', from, to },
    deps(po({ clientGstin: 'GFC', clientName: 'Firstclub', dispatchDate: '2026-08-12', expiryDate: '2026-08-20' })), NOW)
  const draft = await PoDraft.findById(out.draftId).lean() as any
  expect(new Date(draft.dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-19')   // one day before the printed expiry
  await ClientTerms.deleteMany({ orgId: 'P' })
})

test('sends a per-PO acknowledgment email on buffer (client + delivery date)', async () => {
  await connectDB(); await seedOrgP()
  await Organization.updateOne({ slug: 'P' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out = await processInboundPo({ emailId: 'e1', from, to }, deps(po()), NOW)
  expect(out.status).toBe('buffered')
  expect(spy).toHaveBeenCalledTimes(1)
  const [toList, subject] = spy.mock.calls[0]
  expect(toList).toContain('ops@millstory.in')
  expect(subject).toMatch(/PO received/i)
  spy.mockRestore()
})

test('a second PO, same client + same delivery day, GROUPS into the open run (one draft, two members)', async () => {
  await connectDB(); await seedOrgP()
  await processInboundPo({ emailId: 'e1', from, to }, deps(po({ poNumber: 'MOKSH-1' })), NOW)
  const out2 = await processInboundPo({ emailId: 'e2', from, to }, deps(po({ poNumber: 'MOKSH-2', lines: [{ clientSku: 'MAIDA-1KG', description: 'Maida 1kg', qty: 4, hsn: null, unitPrice: 40, gstRate: 5 }] })), new Date(NOW.getTime() + 5 * 60_000))
  expect(out2.status).toBe('grouped')
  const drafts = await PoDraft.find({ orgId: 'P', status: 'buffering' }).lean() as any[]
  expect(drafts).toHaveLength(1)
  expect(drafts[0].sourcePos.map((s: any) => s.poNumber).sort()).toEqual(['MOKSH-1', 'MOKSH-2'])
  expect(drafts[0].poNumber).toContain(' + ')                 // joined run label
  expect(new Date(drafts[0].bufferUntil).getTime()).toBe(NOW.getTime() + 60 * 60_000)  // window NOT extended
})

test('POs arriving TOGETHER all land in ONE run — none split off, none lost (Moksh 6/9/11/13 Nov 2026)', async () => {
  await connectDB(); await seedOrgP()
  // Each parse takes a different few ms, like the real model call, so they all reach the grouping step
  // at nearly the same moment — before any of them has saved a run.
  const slow = (parsed: ParsedPo, ms: number) => ({ ...deps(parsed), parsePdf: async () => { await new Promise(r => setTimeout(r, ms)); return parsed } })
  const nums = ['M-1', 'M-2', 'M-3', 'M-4', 'M-5']
  const outs = await Promise.all(nums.map((n, i) =>
    processInboundPo({ emailId: `e${i}`, from, to }, slow(po({ poNumber: n }), 5 + (i % 3) * 3), NOW)))
  expect(outs.filter(o => o.status === 'buffered')).toHaveLength(1)
  expect(outs.filter(o => o.status === 'grouped')).toHaveLength(4)
  const drafts = await PoDraft.find({ orgId: 'P', status: 'buffering' }).lean() as any[]
  expect(drafts).toHaveLength(1)
  expect(drafts[0].sourcePos.map((s: any) => s.poNumber).sort()).toEqual(nums)
})

test('the same PO forwarded twice at the same moment is grouped once', async () => {
  await connectDB(); await seedOrgP()
  await processInboundPo({ emailId: 'e0', from, to }, deps(po({ poNumber: 'M-1' })), NOW)
  await Promise.all([1, 2].map(i => processInboundPo({ emailId: `e${i}`, from, to }, deps(po({ poNumber: 'M-2' })), NOW)))
  const drafts = await PoDraft.find({ orgId: 'P', status: 'buffering' }).lean() as any[]
  expect(drafts).toHaveLength(1)
  expect(drafts[0].sourcePos.map((s: any) => s.poNumber).sort()).toEqual(['M-1', 'M-2'])
})

test('a second PO for a DIFFERENT delivery day starts its own run (not grouped)', async () => {
  await connectDB(); await seedOrgP()
  await processInboundPo({ emailId: 'e1', from, to }, deps(po({ poNumber: 'MOKSH-1', dispatchDate: '2026-08-12' })), NOW)
  const out2 = await processInboundPo({ emailId: 'e2', from, to }, deps(po({ poNumber: 'MOKSH-2', dispatchDate: '2026-08-13' })), NOW)
  expect(out2.status).toBe('buffered')
  expect(await PoDraft.countDocuments({ orgId: 'P', status: 'buffering' })).toBe(2)
})

test('a re-forwarded PO (same PO number) is skipped as a duplicate AND emails a human (not silent)', async () => {
  await connectDB(); await seedOrgP()
  await Organization.updateOne({ slug: 'P' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  await processInboundPo({ emailId: 'e1', from, to }, deps(po({ poNumber: 'MOKSH-1' })), NOW)
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out2 = await processInboundPo({ emailId: 'e1b', from, to }, deps(po({ poNumber: 'MOKSH-1' })), NOW)
  expect(out2).toMatchObject({ status: 'skipped', reason: 'duplicate', poNumber: 'MOKSH-1' })
  expect(await PoDraft.countDocuments({ orgId: 'P' })).toBe(1)
  expect(spy).toHaveBeenCalledTimes(1)
  expect(spy.mock.calls[0][1]).toMatch(/already in MFlow/i)
  spy.mockRestore()
})

// ---- "nothing silently fails" handoffs ---------------------------------------------------------

test('an un-allowlisted sender is rejected WITHOUT fetching the attachment, and ops is emailed', async () => {
  await connectDB(); await seedOrgP()
  await Organization.updateOne({ slug: 'P' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const fetchPdf = vi.fn(async () => ({ filename: 'po.pdf', base64: B64 }))
  const out = await processInboundPo({ emailId: 'e1', from: 'evil@phish.com', to }, { fetchPdf, parsePdf: async () => po() }, NOW)
  expect(out).toEqual({ status: 'rejected', reason: 'sender_not_allowed' })
  expect(fetchPdf).not.toHaveBeenCalled()
  expect(spy).toHaveBeenCalledTimes(1)
  expect(await PoDraft.countDocuments({ orgId: 'P' })).toBe(0)
  spy.mockRestore()
})

test('a weak parse (no PO number) still lands an editable review draft and emails a human', async () => {
  await connectDB(); await seedOrgP()
  await Organization.updateOne({ slug: 'P' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out = await processInboundPo({ emailId: 'e1', from, to }, deps(po({ poNumber: '' })), NOW)
  expect(out.status).toBe('review')
  expect(out.reason).toBe('weak_parse')
  const draft = await PoDraft.findById(out.draftId).lean() as any
  expect(draft.status).toBe('review')
  expect(spy).toHaveBeenCalledTimes(1)
  spy.mockRestore()
})

test('a good PO with NO delivery date goes to review (cannot group/schedule) and emails a human', async () => {
  await connectDB(); await seedOrgP()
  await Organization.updateOne({ slug: 'P' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out = await processInboundPo({ emailId: 'e1', from, to }, deps(po({ dispatchDate: null })), NOW)
  expect(out).toMatchObject({ status: 'review', reason: 'no_date', poNumber: 'MOKSH-1' })
  const draft = await PoDraft.findById(out.draftId).lean() as any
  expect(draft.status).toBe('review')
  expect(draft.bufferUntil == null).toBe(true)
  expect(spy).toHaveBeenCalledTimes(1)
  spy.mockRestore()
})

test('no attachment → error + ops emailed (nothing ingested)', async () => {
  await connectDB(); await seedOrgP()
  await Organization.updateOne({ slug: 'P' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out = await processInboundPo({ emailId: 'e1', from, to }, { fetchPdf: async () => null, parsePdf: async () => po() }, NOW)
  expect(out).toEqual({ status: 'error', reason: 'no_pdf' })
  expect(spy).toHaveBeenCalledTimes(1)
  expect(await PoDraft.countDocuments({ orgId: 'P' })).toBe(0)
  spy.mockRestore()
})

test('mail to an address no PO org claims → ignored (so the webhook can fall through to GRN)', async () => {
  await connectDB(); await seedOrgP()
  const out = await processInboundPo({ emailId: 'e1', from, to: ['nobody@nowhere.com'] }, deps(po()), NOW)
  expect(out).toEqual({ status: 'ignored', reason: 'no_matching_org' })
})

// ---- price reconcile guard ----------------------------------------------------------------------

test('flagUnverifiedPrices flags only genuine mismatches; unverifiable/rounding lines pass', () => {
  const [a, b, c, d] = flagUnverifiedPrices([
    { clientSku: 'A', description: '', qty: 10, unitPrice: 40, lineTotal: 400 },   // exact → ok
    { clientSku: 'B', description: '', qty: 10, unitPrice: 40, lineTotal: 4000 },  // 10× off (wrong column) → flagged
    { clientSku: 'C', description: '', qty: 10, unitPrice: 40, lineTotal: null },  // no printed total → unverifiable, passes
    { clientSku: 'D', description: '', qty: 10, unitPrice: 40, lineTotal: 404 },   // 1% rounding → within tolerance
  ])
  expect(a.priceUnverified).toBe(false)
  expect(b.priceUnverified).toBe(true)
  expect(c.priceUnverified).toBe(false)
  expect(d.priceUnverified).toBe(false)
})

test('flagUnverifiedPrices accepts a GST-inclusive printed total, but still flags a genuine wrong-column read at the same rate', () => {
  const [inclusiveOk, wrongColumn, noRate] = flagUnverifiedPrices([
    // 10 × 106.43 = 1064.30 ex-tax; printed total 1117.52 is that ×1.05 (5% GST) — a legitimate
    // GST-inclusive template, not a wrong-column read (reproduces the Zomato Hyperpure incident).
    { clientSku: 'A', description: '', qty: 10, unitPrice: 106.43, gstRate: 5, lineTotal: 1117.52 },
    // A real wrong-column read (10× off) at the same 5% rate must still be flagged — the GST-inclusive
    // fallback must not swallow it.
    { clientSku: 'B', description: '', qty: 10, unitPrice: 106.43, gstRate: 5, lineTotal: 10643 },
    // No gstRate on the line → the GST-inclusive fallback can't apply; falls through to flagged.
    { clientSku: 'C', description: '', qty: 10, unitPrice: 106.43, gstRate: null, lineTotal: 1117.52 },
  ])
  expect(inclusiveOk.priceUnverified).toBe(false)
  expect(wrongColumn.priceUnverified).toBe(true)
  expect(noRate.priceUnverified).toBe(true)
})

test('a PO whose unit price fails the qty×rate reconcile is held for review, not auto-buffered', async () => {
  await connectDB(); await seedOrgP()
  // 10 × 40 = 400, but the printed line total is 4000 — a 10× wrong-column read. (parsePoPdf runs
  // flagUnverifiedPrices in production; the injected parse bypasses it, so apply it here to mirror that.)
  const parsed = po({ lines: flagUnverifiedPrices([{ clientSku: 'MAIDA-1KG', description: 'Maida 1kg', qty: 10, hsn: null, unitPrice: 40, gstRate: 5, lineTotal: 4000 }]) })
  const out = await processInboundPo({ emailId: 'e1', from, to }, deps(parsed), NOW)
  expect(out).toMatchObject({ status: 'review', reason: 'price_unverified' })
  const draft = await PoDraft.findOne({ orgId: 'P' }).lean() as any
  expect(draft.status).toBe('review')
})

test('a PO whose unit price reconciles (qty×rate = line total) still auto-buffers', async () => {
  await connectDB(); await seedOrgP()
  const parsed = po({ lines: flagUnverifiedPrices([{ clientSku: 'MAIDA-1KG', description: 'Maida 1kg', qty: 10, hsn: null, unitPrice: 40, gstRate: 5, lineTotal: 400 }]) })
  const out = await processInboundPo({ emailId: 'e1', from, to }, deps(parsed), NOW)
  expect(out.status).toBe('buffered')
})
