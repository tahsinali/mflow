import { beforeEach, describe, expect, it, vi } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import Challan from './models/Challan'
import SystemFlag from './models/SystemFlag'
import ClientSkuMapping from './models/ClientSkuMapping'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import Organization from './models/Organization'
import * as emailModule from './services/email'
import { processInboundPo } from './services/inboundPo'
import { makeJob, makeTask } from './test/http'
import {
  applyPoRevision, diffPoDates, diffPoLines, hasLineChanges, mentionsRevision,
  summarizeLineDiff, type RawPoLine, type RevisedPo,
} from './services/poRevision'

// A client PO REVISION ("amendment"/"revised" PO carrying a number MFlow already holds). Before this
// the inbound pipeline skipped every repeat number as a duplicate, so an amendment that raised a line
// 216 → 469 was invisible and the order shipped 253 pouches short.
//
// The thing under test: a job COPIES its PO's numbers at creation and each task copies again as
// `volume`, so applying a revision means WRITING the new numbers onto the run, its jobs, and their
// still-open tasks — unless something has already shipped, which refuses.

const ORG = 'org-po-revision'
const GST = '29REVISION001Z5'

const line = (clientSku: string, qty: number, unitPrice: number | null = 50, description = 'Sharbati Atta 1kg'): RawPoLine =>
  ({ clientSku, description, qty, unitPrice, hsn: '1101', gstRate: 5 })

const revisedPo = (lines: RawPoLine[], overrides: Partial<RevisedPo> = {}): RevisedPo => ({
  poNumber: 'PO-REV-1', clientGstin: GST, lines, dispatchDate: new Date('2026-08-20T00:00:00Z'), expiryDate: null, ...overrides,
})

// A run holding ONE member PO. `lines` are the determined production lines (what Create built jobs from).
type RunStatus = 'buffering' | 'review' | 'created' | 'completed'
async function seedRun(status: RunStatus, opts: {
  memberLines?: RawPoLine[]; lines?: any[]; poNumber?: string
} = {}) {
  const memberLines = opts.memberLines ?? [line('ATTA-1KG', 216)]
  const poNumber = opts.poNumber ?? 'PO-REV-1'
  return PoDraft.create({
    orgId: ORG, status, poNumber, clientName: 'Moksh', clientGstin: GST, createdBy: 'seed',
    source: 'inbound_email',
    dispatchTargetDate: new Date('2026-08-20T00:00:00Z'),
    parsedDispatchDate: new Date('2026-08-20T00:00:00Z'),
    sourcePos: [{ poNumber, clientGstin: GST, parsedDispatchDate: new Date('2026-08-20T00:00:00Z'), lines: memberLines }],
    lines: opts.lines ?? memberLines.map(l => ({
      ...l, grainVariety: 'sharbati', productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000,
      packForm: 'pouch', productionMode: 'in_house',
    })),
  })
}

const confirmSku = (clientSku: string, label = 'Sharbati Atta 1kg') => ClientSkuMapping.create({
  orgId: ORG, clientGstin: GST, clientSku, productLabel: label, grainVariety: 'sharbati',
  packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house', status: 'confirmed',
})

beforeEach(async () => {
  await connectDB()
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }),
    Task.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }),
    SystemFlag.deleteMany({ orgId: ORG }), ClientSkuMapping.deleteMany({ orgId: ORG }),
    FinishedGoodsLot.deleteMany({ orgId: ORG }),
  ])
})

// ---- the diff (pure) ---------------------------------------------------------------------------

describe('diffPoLines', () => {
  it('reports a quantity change, an added SKU and a removed SKU', () => {
    const d = diffPoLines(
      [line('A', 216), line('B', 10)],
      [line('A', 469), line('C', 5)],
    )
    expect(d.changed).toMatchObject([{ clientSku: 'A', oldQty: 216, newQty: 469, qtyChanged: true }])
    expect(d.added).toMatchObject([{ clientSku: 'C', newQty: 5, oldQty: null }])
    expect(d.removed).toMatchObject([{ clientSku: 'B', oldQty: 10, newQty: null }])
    expect(hasLineChanges(d)).toBe(true)
  })

  it('an identical re-forward is NOT a change', () => {
    expect(hasLineChanges(diffPoLines([line('A', 216)], [line('A', 216)]))).toBe(false)
  })

  it('a price that differs only by GST (read with vs without 5%) is not a change', () => {
    // Real Hyperpure re-sends, 2026-10-14/16: same quantities, every price ×1.05 one way or the other.
    expect(hasLineChanges(diffPoLines([line('A', 12, 68.57)], [line('A', 12, 72)]))).toBe(false)
    expect(hasLineChanges(diffPoLines([line('B', 4, 111.75)], [line('B', 4, 106.43)]))).toBe(false)
    expect(hasLineChanges(diffPoLines([line('C', 3, 51.75)], [line('C', 3, 49.29)]))).toBe(false)
  })

  it('a real price change, or GST-only price plus a qty change, still counts', () => {
    expect(diffPoLines([line('A', 12, 68.57)], [line('A', 12, 70)]).changed[0].priceChanged).toBe(true)
    const d = diffPoLines([line('A', 12, 68.57)], [line('A', 15, 72)]).changed[0]
    expect(d).toMatchObject({ qtyChanged: true, priceChanged: false })
    // A re-sent document claiming a different GST rate can't launder a price change through it.
    const odd = { ...line('A', 12, 72), gstRate: 18 }
    expect(diffPoLines([line('A', 12, 61.02)], [odd]).changed[0]?.priceChanged).toBe(true)
  })

  it('sums a SKU listed on several lines before comparing', () => {
    expect(hasLineChanges(diffPoLines([line('A', 216)], [line('A', 100), line('A', 116)]))).toBe(false)
    expect(diffPoLines([line('A', 216)], [line('A', 100), line('A', 200)]).changed)
      .toMatchObject([{ clientSku: 'A', oldQty: 216, newQty: 300 }])
  })

  it('reports a price move, but treats a price the revision never printed as a parse gap', () => {
    expect(diffPoLines([line('A', 10, 50)], [line('A', 10, 62)]).changed)
      .toMatchObject([{ clientSku: 'A', priceChanged: true, oldPrice: 50, newPrice: 62 }])
    // no price on the new document → not a price change, and nothing else moved
    expect(hasLineChanges(diffPoLines([line('A', 10, 50)], [line('A', 10, null)]))).toBe(false)
    // sub-paisa noise is not a change
    expect(hasLineChanges(diffPoLines([line('A', 10, 50)], [line('A', 10, 50.004)]))).toBe(false)
  })

  it('summarises for a human', () => {
    const d = diffPoLines([line('A', 216, 50, 'Atta 1kg')], [line('A', 469, 62, 'Atta 1kg')])
    expect(summarizeLineDiff(d)[0]).toBe('• Atta 1kg (A): 216 → 469 units, ₹50 → ₹62 per unit')
  })
})

describe('diffPoDates', () => {
  it('flags a moved delivery date, ignores an unprinted one', () => {
    const aug20 = new Date('2026-08-20T00:00:00Z'), aug22 = new Date('2026-08-22T00:00:00Z')
    expect(diffPoDates(aug20, null, aug22, null).changed).toBe(true)
    expect(diffPoDates(aug20, null, aug20, null).changed).toBe(false)
    expect(diffPoDates(aug20, null, null, null).changed).toBe(false)
  })

  it('says WHICH date moved', () => {
    const aug20 = new Date('2026-08-20T00:00:00Z'), aug30 = new Date('2026-08-30T00:00:00Z')
    expect(diffPoDates(aug20, aug20, aug20, aug30)).toMatchObject({ dispatchMoved: false, expiryMoved: true, changed: true })
  })
})

describe('mentionsRevision', () => {
  it('matches the words a client actually uses, and nothing else', () => {
    for (const s of ['Amendment to PO', 'Revised PO attached', 'PO amended', 'this supersedes the earlier PO', 'REVISION 2'])
      expect(mentionsRevision(s)).toBe(true)
    for (const s of ['New PO attached', 'PO for Thursday', '', null, undefined, 'unrevisedable'])
      expect(mentionsRevision(s)).toBe(false)
  })
})

// ---- applying to a run with no jobs yet ---------------------------------------------------------

describe('applyPoRevision — no production yet', () => {
  it('rewrites the member PO + run lines and archives the superseded version', async () => {
    const draft = await seedRun('review')
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 469)]), 'inbound-email')

    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.mode).toBe('draft')
    expect(r.jobsUpdated).toBe(0)

    const saved = await PoDraft.findById(draft._id).lean() as any
    expect(saved.sourcePos[0].lines[0].qty).toBe(469)
    expect(saved.lines[0].qty).toBe(469)
    // the determined mapping survives — a revision moves numbers, never the product a SKU maps to
    expect(saved.lines[0].packSizeGrams).toBe(1000)
    expect(saved.lines[0].grainVariety).toBe('sharbati')
    // and the version it replaced is recoverable
    expect(saved.revisions).toHaveLength(1)
    expect(saved.revisions[0].priorLines[0].qty).toBe(216)
    expect(saved.revisions[0].summary).toBe('ATTA-1KG 216→469')
    expect(saved.revisions[0].appliedBy).toBe('inbound-email')
    expect(saved.revisions[0].draftStatus).toBe('review')
  })

  it('refuses an identical document (nothing to apply)', async () => {
    const draft = await seedRun('review')
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 216)]), 'inbound-email')
    expect(r).toMatchObject({ ok: false, reason: 'no_changes' })
  })

  it('moves the delivery date only while the run is buffering (machine-owned)', async () => {
    const buffering = await seedRun('buffering')
    const r1 = await applyPoRevision(ORG, buffering, revisedPo([line('ATTA-1KG', 469)], { dispatchDate: new Date('2026-08-25T00:00:00Z') }), 'inbound-email')
    expect(r1.ok && r1.datesApplied).toBe(true)
    expect(new Date((await PoDraft.findById(buffering._id).lean() as any).dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-25')

    // in review a human may own the date — reported, never silently rescheduled
    const review = await seedRun('review', { poNumber: 'PO-REV-2' })
    const r2 = await applyPoRevision(ORG, review, revisedPo([line('ATTA-1KG', 469)], { poNumber: 'PO-REV-2', dispatchDate: new Date('2026-08-25T00:00:00Z') }), 'inbound-email')
    expect(r2.ok && r2.datesApplied).toBe(false)
    expect(r2.ok && r2.dateDiff.changed).toBe(true)
    expect(new Date((await PoDraft.findById(review._id).lean() as any).dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-20')
  })

  it('refuses a run that is already completed', async () => {
    const draft = await seedRun('completed')
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 469)]), 'inbound-email')
    expect(r).toMatchObject({ ok: false, reason: 'run_not_revisable' })
    expect((await PoDraft.findById(draft._id).lean() as any).lines[0].qty).toBe(216)
  })
})

// ---- applying to a LIVE run (jobs already created) ----------------------------------------------

// A `created` run: one job per determined line, the draft line carrying its jobId (what Create stamps).
async function seedCreatedRun(opts: {
  qty?: number; price?: number | null; packedUnits?: number; poNumber?: string
} = {}) {
  const qty = opts.qty ?? 216
  const poNumber = opts.poNumber ?? 'PO-REV-1'
  const job = await makeJob(ORG, {
    poNumber, clientGstin: GST, clientSku: 'ATTA-1KG', grainVariety: 'sharbati',
    qty: (qty * 1000) / 1000, targetUnits: qty, packSizeGrams: 1000,
    unitSellPrice: opts.price ?? 50, status: 'in_progress', dispatchState: 'not_dispatched',
    ...(opts.packedUnits != null ? { packedUnits: opts.packedUnits } : {}),
    sourceAllocations: [{ poNumber, clientGstin: GST, units: qty }],
  })
  // one open task on each unit basis + one already finished (its volume is history, not a target)
  const mill = await makeTask(ORG, { jobId: job._id, taskType: 'miller_milling', status: 'ready', volume: qty, unitBasis: 'kg', expectedMinutes: 99 })
  const carton = await makeTask(ORG, { jobId: job._id, taskType: 'packer_box_and_carton', status: 'ready', volume: qty, unitBasis: 'units', expectedMinutes: 99 })
  const done = await makeTask(ORG, { jobId: job._id, taskType: 'packer_apply_labels', status: 'done', volume: qty, unitBasis: 'units', expectedMinutes: 99 })
  const draft = await seedRun('created', {
    memberLines: [line('ATTA-1KG', qty, opts.price ?? 50)],
    poNumber,
    lines: [{
      ...line('ATTA-1KG', qty, opts.price ?? 50), grainVariety: 'sharbati', productLabel: 'Sharbati Atta 1kg',
      packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house', jobId: job._id,
    }],
  })
  draft.set({ createdJobIds: [job._id] })
  await draft.save()
  return { draft, job, mill, carton, done }
}

describe('applyPoRevision — live run', () => {
  it('re-targets the job and its still-open tasks; a finished task keeps its historical volume', async () => {
    const { draft, job, mill, carton, done } = await seedCreatedRun()
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 469)]), 'inbound-email')

    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r).toMatchObject({ mode: 'jobs', jobsUpdated: 1, jobsCreated: 0, jobsCancelled: 0, held: [] })

    const after = await ProductionJob.findById(job._id).lean() as any
    expect(after.targetUnits).toBe(469)
    expect(after.qty).toBe(469)                                  // 469 × 1000g → kg
    expect(after.sourceAllocations[0].units).toBe(469)            // provenance follows the revision

    // open tasks carry the new number (and a re-derived benchmark); the done one does not move
    expect((await Task.findById(carton._id).lean() as any).volume).toBe(469)
    expect((await Task.findById(mill._id).lean() as any).volume).toBe(469)
    expect((await Task.findById(carton._id).lean() as any).expectedMinutes).not.toBe(99)
    expect((await Task.findById(done._id).lean() as any).volume).toBe(216)
    expect((await Task.findById(done._id).lean() as any).expectedMinutes).toBe(99)
  })

  it('never builds a job for a SKU the revision ADDS — the order line is updated, that is all (jobs retired 2026-10-18)', async () => {
    await confirmSku('ATTA-1KG'); await confirmSku('ATTA-5KG', 'Sharbati Atta 5kg')
    const { draft } = await seedCreatedRun()
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 216), line('ATTA-5KG', 40, 240, 'Sharbati Atta 5kg')]), 'inbound-email')
    expect(r.ok && r.jobsCreated).toBe(0)
    expect(await ProductionJob.countDocuments({ orgId: ORG, clientSku: 'ATTA-5KG' })).toBe(0)
    expect((await PoDraft.findById(draft._id).lean() as any).lines.find((l: any) => l.clientSku === 'ATTA-5KG').qty).toBe(40)
  })

  it('cancels the job for a SKU the revision DROPS', async () => {
    await confirmSku('ATTA-1KG'); await confirmSku('ATTA-5KG', 'Sharbati Atta 5kg')
    const { draft, job } = await seedCreatedRun()
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-5KG', 40, 240, 'Sharbati Atta 5kg')]), 'inbound-email')

    expect(r.ok && r.jobsCancelled).toBe(1)
    expect((await ProductionJob.findById(job._id).lean() as any).status).toBe('cancelled')
    // its floor cards are gone, not left dangling
    expect(await Task.countDocuments({ orgId: ORG, jobId: job._id, status: { $in: ['ready', 'locked'] } })).toBe(0)
  })
})

// ---- the one hard refusal, and the two things a rewrite cannot fix -------------------------------

describe('applyPoRevision — guards and flags', () => {
  it('REFUSES once anything on the run has shipped, and pages instead of writing', async () => {
    const { draft, job } = await seedCreatedRun()
    await Challan.create({
      orgId: ORG, clientGstin: GST, createdBy: 'seed', status: 'dispatched',
      poNumbers: ['PO-REV-1'], lines: [{ clientSku: 'ATTA-1KG', dispatchedUnits: 100, unitSellPrice: 50, gstRate: 5 }],
    })
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 469)]), 'inbound-email')

    expect(r).toMatchObject({ ok: false, reason: 'dispatch_history' })
    // nothing was touched — not the order, not the job
    expect((await PoDraft.findById(draft._id).lean() as any).lines[0].qty).toBe(216)
    expect((await ProductionJob.findById(job._id).lean() as any).targetUnits).toBe(216)
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'po_revision_blocked' }).lean() as any
    expect(flag.severity).toBe('critical')
    expect(flag.message).toMatch(/already shipped/i)
  })

  it('flags over-production when the revision now orders less than is already packed', async () => {
    const { draft } = await seedCreatedRun({ packedUnits: 300 })
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 200)]), 'inbound-email')

    expect(r.ok && r.overproduced).toMatchObject([{ clientSku: 'ATTA-1KG', packedUnits: 300, newTarget: 200 }])
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'po_revision_overproduced' }).lean() as any
    expect(flag.message).toMatch(/100 units have no order behind them/)
  })

  it('restates the shortfall when the revision raises a target a cartoned job already fell short of', async () => {
    const { draft, job } = await seedCreatedRun({ packedUnits: 216 })
    await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 469)]), 'inbound-email')
    expect((await ProductionJob.findById(job._id).lean() as any).shortfallUnits).toBe(253)
  })

  it('pages when a price moves AFTER an FG lot already stamped the old one', async () => {
    const { draft, job } = await seedCreatedRun({ price: 50 })
    await FinishedGoodsLot.create({ orgId: ORG, jobId: job._id, clientSku: 'ATTA-1KG', producedQty: 216, unitSellPrice: 50, createdBy: 'seed' })
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 216, 62)]), 'inbound-email')

    expect(r.ok && r.stalePriceSkus).toEqual(['ATTA-1KG'])
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'po_revision_price_stale' }).lean() as any
    expect(flag.severity).toBe('critical')
    expect(flag.message).toMatch(/costed at the old price/i)
    // the job itself DID take the new price
    expect((await ProductionJob.findById(job._id).lean() as any).unitSellPrice).toBe(62)
  })

  it('does NOT raise the stale-price page when a price moves before anything is costed', async () => {
    const { draft } = await seedCreatedRun({ price: 50 })
    const r = await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 216, 62)]), 'inbound-email')
    expect(r.ok && r.stalePriceSkus).toEqual([])
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'po_revision_price_stale' })).toBe(0)
  })

  it('records the revision on the board for a live run', async () => {
    const { draft } = await seedCreatedRun()
    await applyPoRevision(ORG, draft, revisedPo([line('ATTA-1KG', 469)]), 'inbound-email')
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'po_revised' }).lean() as any
    expect(flag.severity).toBe('info')
    expect(flag.message).toMatch(/1 job\(s\) re-targeted/)
  })
})

// ---- the inbound decision table -----------------------------------------------------------------

describe('processInboundPo — a PO number we already hold', () => {
  const from = 'Ops <ops@moksh.com>'
  const to = ['po@in.millstory.in']
  const B64 = 'JVBERi0xLjQK-revision'

  const parsedPo = (lines: { clientSku: string; qty: number; unitPrice?: number | null }[]) => ({
    poNumber: 'PO-REV-1', clientName: 'Moksh', clientGstin: GST,
    dispatchDate: '2026-08-20', expiryDate: null,
    lines: lines.map(l => ({ clientSku: l.clientSku, description: 'Sharbati Atta 1kg', qty: l.qty, hsn: '1101', unitPrice: l.unitPrice ?? 50, gstRate: 5 })),
  }) as any

  const deps = (parsed: any, body = '') => ({
    fetchPdf: async () => ({ filename: 'po.pdf', base64: B64 }),
    parsePdf: async () => parsed,
    fetchText: async () => body,
  })

  async function seedInboundOrg() {
    await Organization.deleteMany({ slug: ORG })
    await Organization.create({
      name: ORG, slug: ORG,
      settings: {
        inboundPo: { enabled: true, address: 'po@in.millstory.in', allowedSenders: ['@moksh.com'], bufferMinutes: 60 },
        poNotifyEmails: ['ops@millstory.in'],
      },
    })
  }

  it('applies it when the email says "amendment" and the document differs', async () => {
    await seedInboundOrg()
    const draft = await seedRun('review')
    const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)

    const out = await processInboundPo(
      { emailId: 'e-rev', from, to, subject: 'Amendment to PO PO-REV-1' },
      deps(parsedPo([{ clientSku: 'ATTA-1KG', qty: 469 }])),
    )

    expect(out).toMatchObject({ status: 'revised', reason: 'applied_to_draft', poNumber: 'PO-REV-1' })
    expect((await PoDraft.findById(draft._id).lean() as any).lines[0].qty).toBe(469)
    expect(await PoDraft.countDocuments({ orgId: ORG })).toBe(1)        // updated in place, never duplicated
    expect(spy.mock.calls[0][1]).toMatch(/revision applied/i)
    expect(spy.mock.calls[0][3]).toMatch(/216 → 469 units/)            // the delta IS the message
    spy.mockRestore()
  })

  it('finds the keyword in the BODY when the subject is silent', async () => {
    await seedInboundOrg()
    const draft = await seedRun('review')
    const out = await processInboundPo(
      { emailId: 'e-rev2', from, to, subject: 'PO-REV-1' },
      deps(parsedPo([{ clientSku: 'ATTA-1KG', qty: 469 }]), 'Hi, please find the revised PO attached. Thanks'),
    )
    expect(out.status).toBe('revised')
    expect((await PoDraft.findById(draft._id).lean() as any).lines[0].qty).toBe(469)
  })

  it('REPORTS but does not apply a differing document that never calls itself a revision', async () => {
    await seedInboundOrg()
    const draft = await seedRun('review')
    const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)

    const out = await processInboundPo(
      { emailId: 'e-rev3', from, to, subject: 'PO-REV-1' },
      deps(parsedPo([{ clientSku: 'ATTA-1KG', qty: 469 }]), 'Please find attached.'),
    )

    expect(out).toMatchObject({ status: 'revision_review', reason: 'unannounced_change' })
    expect((await PoDraft.findById(draft._id).lean() as any).lines[0].qty).toBe(216)   // untouched
    expect(spy.mock.calls[0][1]).toMatch(/is this a revision/i)
    expect(spy.mock.calls[0][3]).toMatch(/216 → 469 units/)
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'po_revision_unannounced' })).toBe(1)
    spy.mockRestore()
  })

  it('records an expiry-only re-send (client extending the PO) and emails exactly what moved', async () => {
    await seedInboundOrg()
    const draft = await seedRun('review')
    const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)

    const out = await processInboundPo(
      { emailId: 'e-rev6', from, to, subject: 'PO-REV-1' },   // no "revised" keyword — Hyperpure's re-sends carry none either
      deps({ ...parsedPo([{ clientSku: 'ATTA-1KG', qty: 216 }]), expiryDate: '2026-08-30' }),
    )

    expect(out).toMatchObject({ status: 'revised', reason: 'expiry_changed' })
    const after = await PoDraft.findById(draft._id).lean() as any
    expect(after.lines[0].qty).toBe(216)
    expect(after.revisions).toHaveLength(1)                       // on the order's history
    expect(spy.mock.calls[0][1]).toMatch(/PO expiry changed/)
    expect(spy.mock.calls[0][3]).toMatch(/PO expiry: an unspecified date → 30 Aug 2026/)
    expect(spy.mock.calls[0][3]).not.toMatch(/NOT moved the delivery date/)
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'po_revision_unannounced' })).toBe(0)
    spy.mockRestore()
  })

  it('an expiry-only re-send moves the expiry and the ship date, never the address', async () => {
    await seedInboundOrg()
    const draft = await seedRun('buffering')
    await PoDraft.updateOne({ _id: draft._id }, { $set: { 'sourcePos.0.deliveryAddress': 'Old warehouse' } })

    await processInboundPo(
      { emailId: 'e-rev8', from, to, subject: 'PO-REV-1' },
      deps({ ...parsedPo([{ clientSku: 'ATTA-1KG', qty: 216 }]), expiryDate: '2026-08-30', deliveryAddress: 'Somewhere else' }),
    )

    const after = await PoDraft.findById(draft._id).lean() as any
    expect(new Date(after.sourcePos[0].parsedExpiryDate).toISOString().slice(0, 10)).toBe('2026-08-30')
    expect(after.sourcePos[0].deliveryAddress).toBe('Old warehouse')
    expect(new Date(after.dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-29')   // no earlier expiry: the day before the new one
    expect(after.revisions[0].summary).toMatch(/expiry extended/)
  })

  it('an extension moves the ship date by the same days, and a date moved by hand stays', async () => {
    await seedInboundOrg()
    const draft = await seedRun('review')
    await PoDraft.updateOne({ _id: draft._id }, { $set: { 'sourcePos.0.parsedExpiryDate': new Date('2026-08-21T00:00:00Z'), parsedExpiryDate: new Date('2026-08-21T00:00:00Z') } })
    const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
    await processInboundPo({ emailId: 'e-rev8b', from, to, subject: 'PO-REV-1' }, deps({ ...parsedPo([{ clientSku: 'ATTA-1KG', qty: 216 }]), expiryDate: '2026-08-31' }))
    const after = await PoDraft.findById(draft._id).lean() as any
    expect(new Date(after.dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-30')   // was 20 Aug, expiry moved 10 days
    expect(spy.mock.calls[0][3]).toMatch(/Ship date moved by the same number of days/)
    spy.mockRestore()

    const held = await PoDraft.findByIdAndUpdate(draft._id, { $set: { dispatchTargetDate: new Date('2026-08-20T00:00:00Z'), targetMoved: { from: new Date('2026-08-19T00:00:00Z'), at: new Date(), by: 'u' } } })
    await processInboundPo({ emailId: 'e-rev8c', from, to, subject: 'PO-REV-1' }, deps({ ...parsedPo([{ clientSku: 'ATTA-1KG', qty: 216 }]), expiryDate: '2026-09-15' }))
    const after2 = await PoDraft.findById(held!._id).lean() as any
    expect(new Date(after2.dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-20')
    expect(new Date(after2.sourcePos[0].parsedExpiryDate).toISOString().slice(0, 10)).toBe('2026-09-15')
  })

  it('an emailed extension holds the ship date when the jump is too big or the PDF names another company', async () => {
    await seedInboundOrg()
    const draft = await seedRun('review')
    const reset = () => PoDraft.updateOne({ _id: draft._id }, { $set: { 'sourcePos.0.parsedExpiryDate': new Date('2026-08-21T00:00:00Z'), poExpiryDate: new Date('2026-08-21T00:00:00Z'), dispatchTargetDate: new Date('2026-08-20T00:00:00Z') } })
    await reset()
    const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
    await processInboundPo({ emailId: 'e-rev9', from, to, subject: 'PO-REV-1' }, deps({ ...parsedPo([{ clientSku: 'ATTA-1KG', qty: 216 }]), expiryDate: '2026-12-31' }))
    const far = await PoDraft.findById(draft._id).lean() as any
    expect(new Date(far.dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-20')
    expect(spy.mock.calls[0][3]).toMatch(/Ship date NOT moved/)
    spy.mockRestore()

    await reset()
    const { recordExpiryExtension } = await import('./services/poRevision')
    const fresh = await PoDraft.findById(draft._id)
    const r = await recordExpiryExtension(fresh, 'PO-REV-1', new Date('2026-08-31T00:00:00Z'), 'test', '29ZZZZZ9999Z1Z5')
    expect(r && r.newTarget).toBe(null)
    expect(r && r.held).toMatch(/same company/)
    await reset()
    const noGstin = await recordExpiryExtension(await PoDraft.findById(draft._id), 'PO-REV-1', new Date('2026-08-31T00:00:00Z'), 'test', null)
    expect(noGstin && noGstin.newTarget).toBe(null)
  })

  it('a shorter expiry by email does not touch the batch expiry or the ship date', async () => {
    await seedInboundOrg()
    const draft = await seedRun('review')
    await PoDraft.updateOne({ _id: draft._id }, { $set: { 'sourcePos.0.parsedExpiryDate': new Date('2026-08-25T00:00:00Z'), poExpiryDate: new Date('2026-08-25T00:00:00Z') } })
    await processInboundPo({ emailId: 'e-rev10', from, to, subject: 'PO-REV-1' }, deps({ ...parsedPo([{ clientSku: 'ATTA-1KG', qty: 216 }]), expiryDate: '2026-08-22' }))
    const after = await PoDraft.findById(draft._id).lean() as any
    expect(new Date(after.poExpiryDate).toISOString().slice(0, 10)).toBe('2026-08-25')
    expect(new Date(after.dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-20')
  })

  it('names a moved date in "What changed" and stays quiet about a date that did not move', async () => {
    await seedInboundOrg()
    await seedRun('review')
    const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)

    await processInboundPo(
      { emailId: 'e-rev7', from, to, subject: 'Amended PO PO-REV-1' },
      deps({ ...parsedPo([{ clientSku: 'ATTA-1KG', qty: 469 }]), expiryDate: '2026-08-30' }),
    )

    const body = spy.mock.calls[0][3] as string
    expect(body).toMatch(/216 → 469 units/)
    expect(body).toMatch(/PO expiry: .* → 30 Aug 2026/)
    expect(body).not.toMatch(/Delivery date/)
    expect(body).not.toMatch(/NOT moved the delivery date/)
    spy.mockRestore()
  })

  it('still skips an identical re-forward as a duplicate, even when it says "revised"', async () => {
    await seedInboundOrg()
    await seedRun('review')
    const out = await processInboundPo(
      { emailId: 'e-rev4', from, to, subject: 'Revised PO PO-REV-1' },
      deps(parsedPo([{ clientSku: 'ATTA-1KG', qty: 216 }])),
    )
    expect(out).toMatchObject({ status: 'skipped', reason: 'duplicate' })
  })

  it('reports a revision that arrives after dispatch instead of rewriting the order', async () => {
    await seedInboundOrg()
    const { draft, job } = await seedCreatedRun()
    await Challan.create({
      orgId: ORG, clientGstin: GST, createdBy: 'seed', status: 'dispatched',
      poNumbers: ['PO-REV-1'], lines: [{ clientSku: 'ATTA-1KG', dispatchedUnits: 216, unitSellPrice: 50, gstRate: 5 }],
    })
    const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)

    const out = await processInboundPo(
      { emailId: 'e-rev5', from, to, subject: 'Amended PO PO-REV-1' },
      deps(parsedPo([{ clientSku: 'ATTA-1KG', qty: 469 }])),
    )

    expect(out).toMatchObject({ status: 'revision_review', reason: 'dispatch_history' })
    expect((await ProductionJob.findById(job._id).lean() as any).targetUnits).toBe(216)
    expect((await PoDraft.findById(draft._id).lean() as any).lines[0].qty).toBe(216)
    expect(spy.mock.calls[0][1]).toMatch(/already shipped/i)
    expect(spy.mock.calls[0][3]).toMatch(/credit note/i)
    spy.mockRestore()
  })
})
