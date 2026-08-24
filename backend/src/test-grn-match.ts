import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import GrnReceipt from './models/GrnReceipt'
import { resolveGrnToPo, poNumbersMatch, poCandidates, parenPoRef } from './services/grnMatch'

const ORG = 'grn-match-test'

async function reset() {
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }),
    Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
}

async function seedPo(poNumber: string, gstin: string, clientName: string) {
  await PoDraft.create({ orgId: ORG, poNumber, clientName, clientGstin: gstin, createdBy: 's', status: 'created',
    dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber, clientGstin: gstin, lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 10, deliveryDeadline: new Date('2026-07-04'),
    createdBy: 's', poNumber, clientGstin: gstin, status: 'dispatched', sourceAllocations: [{ poNumber, clientGstin: gstin, units: 10 }] })
  await Challan.create({ orgId: ORG, clientGstin: gstin, clientName, poNumbers: [poNumber], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
}

test('unique PO → matched', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  const r = await resolveGrnToPo(ORG, { poNumber: 'po1', client: { name: null, gstin: null }, lines: [] }, 'h1', 'url1')
  expect(r.resolution).toBe('matched')
  expect(r.matchedPo).toMatchObject({ poNumber: 'PO1', clientGstin: 'G1' })
})

test('an empty manual-create draft (no poNumber) in the org does not crash resolution', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  // Reproduces the prod incident: routes/po.ts POST /manual leaves an abandoned draft with no
  // poNumber, status 'review', sitting in the same org as real POs.
  await PoDraft.create({ orgId: ORG, source: 'manual', status: 'review', clientName: '', clientGstin: 'G2',
    sourcePos: [{ clientGstin: 'G2', lines: [] }], lines: [], createdBy: 's' })
  const r = await resolveGrnToPo(ORG, { poNumber: 'po1', client: { name: null, gstin: null }, lines: [] }, 'h2', 'url2')
  expect(r.resolution).toBe('matched')
  expect(r.matchedPo).toMatchObject({ poNumber: 'PO1', clientGstin: 'G1' })
})

test('no PO parsed → no_po; unknown PO → no_po', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  expect((await resolveGrnToPo(ORG, { poNumber: null, client: { name: null, gstin: null }, lines: [] }, 'h', undefined)).resolution).toBe('no_po')
  expect((await resolveGrnToPo(ORG, { poNumber: 'NOPE', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)).resolution).toBe('no_po')
})

test('same PO number, two clients → ambiguous unless client narrows it', async () => {
  await connectDB(); await reset(); await seedPo('DUP', 'G1', 'Acme'); await seedPo('DUP', 'G2', 'Beta')
  const amb = await resolveGrnToPo(ORG, { poNumber: 'DUP', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)
  expect(amb.resolution).toBe('ambiguous')
  expect(amb.candidatePos?.length).toBe(2)
  const narrowed = await resolveGrnToPo(ORG, { poNumber: 'DUP', client: { name: null, gstin: 'G2' }, lines: [] }, 'h', undefined)
  expect(narrowed.resolution).toBe('matched')
  expect(narrowed.matchedPo?.clientGstin).toBe('G2')
})

// ---- poNumbersMatch (pure) -------------------------------------------------------------------

test('poNumbersMatch: exact match is case-insensitive', () => {
  expect(poNumbersMatch('PO1', 'po1')).toBe(true)
  expect(poNumbersMatch('41693910005559', '41693910005559')).toBe(true)
})

test('poNumbersMatch: a bare significant number matches a delimited token of a wrapped PO', () => {
  // firstclub stores PO-<millstoryNo>-<warehouse>; the GRN reports the bare millstory number.
  expect(poNumbersMatch('PO-139015-FRHBLRKKH01', '139015')).toBe(true)
  expect(poNumbersMatch('139015', 'PO-139015-FRHBLRKKH01')).toBe(true)
})

test('poNumbersMatch: does NOT loose-substring match and ignores insignificant tokens', () => {
  expect(poNumbersMatch('PO-139015-FRHBLRKKH01', '141088')).toBe(false)   // different number
  expect(poNumbersMatch('PO-139015-FRHBLRKKH01', 'PO')).toBe(false)       // generic token, no digit
  expect(poNumbersMatch('BLRPO131711', '131711')).toBe(false)            // no delimiter → not a token
  expect(poNumbersMatch('PO-139015-FRHBLRKKH01', '1390')).toBe(false)    // partial, not whole token
})

// ---- parenPoRef (pure) -----------------------------------------------------------------------

test('parenPoRef: extracts a parenthesised 5+-digit PO reference from email text', () => {
  expect(parenPoRef('...PO Number: 141088 ... PO Name: Mill Story Revised Po(139015)-07.08.2026')).toBe('139015')
  expect(parenPoRef('Mill Story Revised Po(134688)-04/08/2026')).toBe('134688')
})

test('parenPoRef: null when there is no parenthesised group (loose numbers are NOT trusted)', () => {
  expect(parenPoRef('PO Number: 141088  Invoice: MS0716  GRN-126088')).toBeNull()   // no parens → no ref
  expect(parenPoRef('order (123) tiny')).toBeNull()                                 // <5 digits
  expect(parenPoRef(null)).toBeNull()
  expect(parenPoRef('')).toBeNull()
})

// ---- poCandidates (pure) ---------------------------------------------------------------------

test('poCandidates: the email-mined priority ref is tried BEFORE the document PO number', () => {
  expect(poCandidates({ poNumber: '141088', priorityPoRef: '139015', client: { name: null, gstin: null }, lines: [] }))
    .toEqual(['139015', '141088'])
})

test('poCandidates: falls back to the primary PO number when there is no priority ref; dedups; drops blanks', () => {
  expect(poCandidates({ poNumber: '141088', client: { name: null, gstin: null }, lines: [] })).toEqual(['141088'])
  // priority ref is tried first, so the case-insensitive dedup keeps its casing ('po1'); either matches anyway.
  expect(poCandidates({ poNumber: 'PO1', priorityPoRef: 'po1', client: { name: null, gstin: null }, lines: [] })).toEqual(['po1'])
  expect(poCandidates({ poNumber: null, priorityPoRef: null, client: { name: null, gstin: null }, lines: [] })).toEqual([])
})

// ---- resolveGrnToPo: PO-name extraction + wrapped-format match -------------------------------

test('resolveGrnToPo: matches the millstory PO from the email-mined priority ref, not the client PO number', async () => {
  await connectDB(); await reset(); await seedPo('PO-139015-FRHBLRKKH01', 'G1', 'Firstclub')
  const r = await resolveGrnToPo(ORG,
    { poNumber: '141088', priorityPoRef: '139015', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)
  expect(r.resolution).toBe('matched')
  expect(r.matchedPo?.poNumber).toBe('PO-139015-FRHBLRKKH01')
})

test('resolveGrnToPo: the priority ref wins even when the client PO number also matches a PO', async () => {
  await connectDB(); await reset()
  await seedPo('PO-139015-FRHBLRKKH01', 'G1', 'Firstclub')   // the real millstory PO
  await seedPo('141088', 'G9', 'Someone Else')               // a decoy that equals the client PO number
  const r = await resolveGrnToPo(ORG,
    { poNumber: '141088', priorityPoRef: '139015', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)
  expect(r.resolution).toBe('matched')
  expect(r.matchedPo?.poNumber).toBe('PO-139015-FRHBLRKKH01')
})

test('already-uploaded file hash → duplicate', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  await GrnReceipt.create({ orgId: ORG, poNumber: 'PO1', clientGstin: 'G1', clientName: 'Acme', isTest: false,
    grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'dup', parsedLines: [] }] })
  const r = await resolveGrnToPo(ORG, { poNumber: 'PO1', client: { name: null, gstin: null }, lines: [] }, 'dup', undefined)
  expect(r.resolution).toBe('duplicate')
})
