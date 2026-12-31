import { vi, test, expect, beforeEach } from 'vitest'
vi.mock('./services/bankStatementParse', async (orig) => {
  const actual = await orig() as any
  return { ...actual, parseBankStatement: vi.fn(async () => ({
    month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000,
    lines: [
      { date: '2026-07-05', description: 'NEFT ACME', counterparty: 'Acme Foods', direction: 'in', amount: 420000, suggestedCategory: 'Client receipts' },
      { date: '2026-07-07', description: 'RENT', counterparty: 'Landlord', direction: 'out', amount: 45000, suggestedCategory: 'Rent' },
    ],
  })) }
})

import mongoose from 'mongoose'
import { connectDB } from './db'
import Organization from './models/Organization'
import { as, makeOrg } from './test/http'
import { normalizeParsedStatement, parseBankStatement } from './services/bankStatementParse'
import { transactionKey, deriveMonthlyBalances } from './services/bankStatementSplit'
import BankStatement from './models/BankStatement'
import CounterpartyMapping from './models/CounterpartyMapping'
import BankStatementParseCache from './models/BankStatementParseCache'

const A_CSV = Buffer.from('date,desc,amt\n2026-07-05,NEFT ACME,420000').toString('base64')

let orgId: string
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const acc = () => as({ uid: 'acc', roles: ['accountant'], orgId, displayName: 'Accountant' })
const miller = () => as({ uid: 'm', roles: ['miller'], orgId, displayName: 'Mel' })

beforeEach(async () => {
  await connectDB(); orgId = await makeOrg()
  await BankStatement.syncIndexes()  // ensure the unique (orgId, month, accountLabel) index enforces the reject
})

test('Organization accepts incomeCategories + expense isTransfer', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [
        { key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false },
        { key: 'other_income', label: 'Other income' }, // omit active/isTransfer -> should default
      ],
      'settings.expenseCategories': [{ key: 'xfer', label: 'Inter-account transfer', active: true, usableFor: ['expense'], costType: 'excluded', isTransfer: true }],
    },
  })
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  const [receipts, other] = org.settings.incomeCategories
  expect(receipts.key).toBe('client_receipts')
  expect(org.settings.expenseCategories[0].isTransfer).toBe(true)

  // Defaults apply when active/isTransfer are omitted on insert.
  expect(other.key).toBe('other_income')
  expect(other.active).toBe(true)
  expect(other.isTransfer).toBe(false)

  // Income category subdocs must not carry an implicit _id (schema declared with { _id: false }).
  expect(receipts._id).toBeUndefined()
  expect(other._id).toBeUndefined()
})

test('normalizeParsedStatement shapes and cleans raw Claude output', () => {
  const out = normalizeParsedStatement({
    month: ' 2026-07 ', accountLabel: 'HDFC Current',
    openingBalance: '1000', closingBalance: 2500,
    lines: [
      { date: '2026-07-05', description: 'NEFT ACME', counterparty: ' Acme Foods ', direction: 'credit', amount: '420000', suggestedCategory: 'Client receipts' }, // valid direction, lowercase 'credit' -> in
      { date: '2026-07-07', description: 'RENT', counterparty: 'Landlord', direction: 'DEBIT', amount: 45000 }, // valid direction, uppercase 'DEBIT' -> out
      { description: 'no amount', direction: 'out' },                                                            // dropped: missing amount
      { date: '2026-07-09', description: 'x', direction: 'out', amount: -22000 },                                // abs()
      { date: '2026-07-10', description: 'sideways payment', direction: 'sideways', amount: 100 },               // dropped: unmappable direction
      { date: '2026-07-11', description: 'no direction field', amount: 200 },                                    // dropped: missing direction
    ],
  })
  expect(out.month).toBe('2026-07')
  expect(out.openingBalance).toBe(1000)
  expect(out.lines).toHaveLength(3)
  expect(out.lines[0].direction).toBe('in')  // credit → in (case-insensitive)
  expect(out.lines[0].counterparty).toBe('Acme Foods')
  expect(out.lines[1].direction).toBe('out') // DEBIT → out (case-insensitive)
  expect(out.lines[2].amount).toBe(22000)    // abs
})

test('normalizeParsedStatement keeps a genuine null openingBalance as null, not 0', () => {
  const out = normalizeParsedStatement({ month: '2026-07', openingBalance: null, closingBalance: 466000, lines: [] })
  expect(out.openingBalance).toBeNull()
  expect(out.closingBalance).toBe(466000)
})

test('normalizeParsedStatement derives opening/closing from the true earliest/latest row, not raw parse order', () => {
  // Newest-first input (as a real bank export lists), including same-day ties with distinct times —
  // the file-level derivation must sort chronologically before picking "first"/"last", the same as
  // deriveMonthlyBalances, or the two disagree (the actual bug: upload preview vs. what gets saved).
  const out = normalizeParsedStatement({
    lines: [
      { date: '2026-08-13T20:52:00', description: 'x', direction: 'out', amount: 500, balanceAfter: 9000 },
      { date: '2026-08-01T18:51:00', description: 'x', direction: 'in', amount: 200, balanceAfter: 9500 },
      { date: '2026-08-01T08:36:00', description: 'x', direction: 'in', amount: 300, balanceAfter: 9300 }, // true first
    ],
  })
  expect(out.openingBalance).toBe(9000) // 9300 balanceAfter - 300 credit = balance before the true first row
  expect(out.closingBalance).toBe(9000) // the true last (latest-timestamped) row's own balanceAfter
})

test('normalizeParsedStatement validates categoryKey against the chart + direction', () => {
  const chart = {
    income: [{ key: 'client_receipts', label: 'Client receipts' }],
    expense: [{ key: 'delivery', label: 'Delivery' }],
  }
  const out = normalizeParsedStatement({
    lines: [
      { date: '2026-07-05', description: 'PORTER rider A', direction: 'out', amount: 120, categoryKey: 'delivery', sourceCategory: 'Delivery' },     // valid expense key on a debit
      { date: '2026-07-06', description: 'PORTER rider B', direction: 'out', amount: 130, categoryKey: 'client_receipts' },                           // income key on a debit → dropped
      { date: '2026-07-07', description: 'mystery', direction: 'out', amount: 50, categoryKey: 'not_a_key', sourceCategory: 'Genset Diesel' },        // hallucinated key → dropped, source label kept
    ],
  }, chart)
  expect(out.lines[0].categoryKey).toBe('delivery')
  expect(out.lines[0].sourceCategory).toBe('Delivery')
  expect(out.lines[1].categoryKey).toBeNull()             // income key rejected on a debit
  expect(out.lines[2].categoryKey).toBeNull()             // key not in chart rejected
  expect(out.lines[2].sourceCategory).toBe('Genset Diesel')
})

test('normalizeParsedStatement leaves categoryKey null when no chart is supplied', () => {
  const out = normalizeParsedStatement({
    lines: [{ date: '2026-07-05', description: 'x', direction: 'out', amount: 10, categoryKey: 'delivery' }],
  })
  expect(out.lines[0].categoryKey).toBeNull()
})

test('normalizeParsedStatement nulls a malformed or absent month', () => {
  expect(normalizeParsedStatement({ month: '2026/07', lines: [] }).month).toBeNull()   // wrong separator
  expect(normalizeParsedStatement({ month: 'July 2026', lines: [] }).month).toBeNull() // not YYYY-MM shape
  expect(normalizeParsedStatement({ lines: [] }).month).toBeNull()                     // absent
})

test('BankStatement persists embedded lines + unique on (org,month,account)', async () => {
  await BankStatement.create({
    orgId, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 2000,
    status: 'committed', uploadedBy: 'pm',
    lines: [{ date: new Date('2026-07-05'), description: 'x', direction: 'in', amount: 420000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts', isTransfer: false, source: 'parsed' }],
  })
  await expect(BankStatement.create({ orgId, month: '2026-07', accountLabel: 'HDFC', uploadedBy: 'pm' }))
    .rejects.toThrow() // duplicate key
  await CounterpartyMapping.updateOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' },
    { $set: { categoryKey: 'client_receipts', categoryLabel: 'Client receipts', updatedBy: 'pm' } }, { upsert: true })
  const m = await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' }).lean() as any
  expect(m.categoryKey).toBe('client_receipts')
})

test('resolve caches parse + pre-applies mappings; commit writes from cache (tamper-proof)', async () => {
  // Both tags used below must be registered categories — commit now validates categoryKey against the org's chart.
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.expenseCategories': [{ key: 'rent', label: 'Rent', active: true, isTransfer: false }],
      'settings.bankAccounts': [{ label: 'HDFC', active: true }],
    },
  })
  // A remembered mapping should pre-tag the ACME line on resolve.
  await CounterpartyMapping.updateOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' },
    { $set: { categoryKey: 'client_receipts', categoryLabel: 'Client receipts', updatedBy: 'pm' } }, { upsert: true })

  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(200)
  expect(r.body.fileHash).toBeTruthy()
  const acme = r.body.lines.find((l: any) => l.counterparty === 'Acme Foods')
  expect(acme.categoryKey).toBe('client_receipts')  // pre-applied from memory

  const cached = await BankStatementParseCache.findOne({ orgId, fileHash: r.body.fileHash }).lean() as any
  expect(cached.parsedLines).toHaveLength(2)

  // Commit: body tries to tamper the amount (99) — must be ignored; cache value (420000) wins.
  const c = await acc().post('/api/bank-statements/commit').send({
    fileHash: r.body.fileHash, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000,
    lines: [{ index: 0, categoryKey: 'client_receipts', amount: 99 }, { index: 1, categoryKey: 'rent' }],
  })
  expect(c.status).toBe(200)
  const stmt = await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any
  expect(stmt.status).toBe('committed')
  expect(stmt.lines[0].amount).toBe(420000)               // NOT 99 — cache wins
  expect(stmt.lines[0].categoryKey).toBe('client_receipts')
  expect(stmt.totalsByCategory.in.client_receipts).toBe(420000)
  // New mapping learned for the rent counterparty.
  const learned = await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'landlord', direction: 'out' }).lean() as any
  expect(learned.categoryKey).toBe('rent')
  // Parse cache cleared after commit.
  expect(await BankStatementParseCache.findOne({ orgId, fileHash: r.body.fileHash })).toBeNull()
})

test('miller cannot resolve (403)', async () => {
  const r = await miller().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(403)
})

import AccountEntry from './models/AccountEntry'
import { computeMonthAggregate } from './services/bankStatementAggregate'

async function commitStmt(account: string, opening: number, closing: number, lines: any[]) {
  await BankStatement.create({ orgId, month: '2026-07', accountLabel: account, openingBalance: opening,
    closingBalance: closing, status: 'committed', uploadedBy: 'pm', lines,
    totalsByCategory: { in: {}, out: {} } })
}

test('month aggregate: transfers excluded from net; handshake sums closings', async () => {
  await commitStmt('HDFC', 1000, 466000, [
    { direction: 'in', amount: 420000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts', isTransfer: false },
    { direction: 'out', amount: 45000, categoryKey: 'rent', categoryLabel: 'Rent', isTransfer: false },
    { direction: 'out', amount: 100000, categoryKey: 'xfer', categoryLabel: 'Transfer', isTransfer: true }, // excluded
  ])
  await commitStmt('ICICI', 0, 100000, [
    { direction: 'in', amount: 100000, categoryKey: 'xfer', categoryLabel: 'Transfer', isTransfer: true },  // excluded
  ])
  // MFlow money-in: a settled receivable in July.
  await AccountEntry.create({ orgId, type: 'receivable', source: { kind: 'challan', id: new mongoose.Types.ObjectId() },
    amount: 420000, status: 'settled', settledAt: new Date('2026-07-10') })
  await AccountEntry.create({ orgId, type: 'payable', source: { kind: 'expense', id: new mongoose.Types.ObjectId() },
    amount: 45000, status: 'settled', settledAt: new Date('2026-07-08') })

  const g = await acc().get('/api/bank-statements?month=2026-07')
  expect(g.status).toBe(200)
  expect(g.body.bankNet).toBe(375000)   // 420000 - 45000 (transfers dropped)
  expect(g.body.mflowNet).toBe(375000)  // 420000 - 45000
  expect(g.body.match).toBe(true)
  expect(g.body.closingSum).toBe(566000) // 466000 + 100000

  const h = await acc().post('/api/bank-statements/handshake?month=2026-07')
  expect(h.status).toBe(200)
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  expect(org.settings.cashOnHand).toBe(566000)
})

test('PATCH /:id/lines retags a committed statement + re-derives totals (edit-after-commit)', async () => {
  // Seed an expense key so the endpoint's chart validation accepts the retag.
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': [{ key: 'rent', label: 'Rent', active: true, isTransfer: false }] } })
  await commitStmt('KOTAK', 0, 1000, [
    { direction: 'out', amount: 300, categoryKey: null, categoryLabel: null, isTransfer: false, counterparty: 'PORTER RIDER 9', description: 'UPI' },
  ])
  const g = await acc().get('/api/bank-statements?month=2026-07')
  const kotak = g.body.accounts.find((a: any) => a.accountLabel === 'KOTAK')
  const res = await acc().patch(`/api/bank-statements/${kotak.id}/lines`).send({ lines: [{ index: 0, categoryKey: 'rent' }] })
  expect(res.status).toBe(200)
  const s = await acc().get(`/api/bank-statements/${kotak.id}`)
  expect(s.body.statement.lines[0].categoryKey).toBe('rent')
  expect(s.body.statement.totalsByCategory.out.rent).toBe(300)
})

test('month aggregate surfaces the untagged remainder per direction (reconciles the section total)', async () => {
  await commitStmt('IDFC', 0, 700, [
    { direction: 'out', amount: 500, categoryKey: 'rent', categoryLabel: 'Rent', isTransfer: false },
    { direction: 'out', amount: 200, categoryKey: null, categoryLabel: null, isTransfer: false },  // untagged out
    { direction: 'in', amount: 900, categoryKey: null, categoryLabel: null, isTransfer: false },   // untagged in
  ])
  const g = await acc().get('/api/bank-statements?month=2026-07')
  expect(g.status).toBe(200)
  expect(g.body.untagged.out).toMatchObject({ count: 1, amount: 200 })
  expect(g.body.untagged.in).toMatchObject({ count: 1, amount: 900 })
  // listed categories + untagged must equal the section total.
  const outCats = Object.values(g.body.byCategory.out).reduce((s: number, c: any) => s + c.amount, 0)
  expect(outCats + g.body.untagged.out.amount).toBe(g.body.outSum)
})

test('month aggregate exposes account id + lineCount; GET /:id returns the committed rows', async () => {
  await commitStmt('AXIS', 0, 5000, [
    { direction: 'in', amount: 5000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts', isTransfer: false },
    { direction: 'out', amount: 200, categoryKey: 'rent', categoryLabel: 'Rent', isTransfer: false },
  ])
  const g = await acc().get('/api/bank-statements?month=2026-07')
  expect(g.status).toBe(200)
  const axis = g.body.accounts.find((a: any) => a.accountLabel === 'AXIS')
  expect(typeof axis.id).toBe('string')     // frontend needs the id to fetch rows
  expect(axis.lineCount).toBe(2)
  // The rows are fetchable on demand and carry the tagged detail.
  const s = await acc().get(`/api/bank-statements/${axis.id}`)
  expect(s.status).toBe(200)
  expect(s.body.statement.lines).toHaveLength(2)
  expect(s.body.statement.lines[0].amount).toBe(5000)
})

test('month aggregate: UTC month window has no boundary gap (timezone-independent)', async () => {
  // One settled receivable at the last instant of July (UTC), one at the first instant of August (UTC).
  // Both must be counted exactly once — never dropped, never double-counted — regardless of process TZ.
  await AccountEntry.create({ orgId, type: 'receivable', source: { kind: 'challan', id: new mongoose.Types.ObjectId() },
    amount: 111, status: 'settled', settledAt: new Date('2026-07-31T23:30:00.000Z') })
  await AccountEntry.create({ orgId, type: 'receivable', source: { kind: 'challan', id: new mongoose.Types.ObjectId() },
    amount: 222, status: 'settled', settledAt: new Date('2026-08-01T00:30:00.000Z') })

  const july = await computeMonthAggregate(orgId, '2026-07')
  expect(july.mflowNet).toBe(111)   // July entry counted, August entry NOT counted

  const august = await computeMonthAggregate(orgId, '2026-08')
  expect(august.mflowNet).toBe(222) // August entry counted, July entry NOT counted
})

import { buildSummaryCsv, buildLedgerCsv } from './services/bankStatementExport'

test('admin persists incomeCategories + expense isTransfer; accountant blocked', async () => {
  const ok = await pm().patch('/api/admin/scheduling-config').send({
    incomeCategories: [{ label: 'Client receipts', active: true, isTransfer: false }, { label: 'Inter-account transfer', isTransfer: true }],
    expenseCategories: [{ key: 'rent', label: 'Rent', usableFor: ['expense'], costType: 'overhead', isTransfer: false },
      { key: 'xfer', label: 'Inter-account transfer', usableFor: ['expense'], costType: 'excluded', isTransfer: true }],
  })
  expect(ok.status).toBe(200)
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  expect(org.settings.incomeCategories.find((c: any) => c.key === 'inter_account_transfer').isTransfer).toBe(true)
  expect(org.settings.expenseCategories.find((c: any) => c.key === 'xfer').isTransfer).toBe(true)

  const denied = await acc().patch('/api/admin/scheduling-config').send({ incomeCategories: [] })
  expect(denied.status).toBe(403)
})

test('GET /bank-statements/categories: accountant gets seeded categories, miller 403', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [
        { key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false },
        { key: 'old_income', label: 'Old income', active: false }, // inactive -> excluded
      ],
      'settings.expenseCategories': [
        { key: 'rent', label: 'Rent', active: true, isTransfer: false },
        { key: 'xfer', label: 'Inter-account transfer', active: true, isTransfer: true },
      ],
    },
  })

  const ok = await acc().get('/api/bank-statements/categories')
  expect(ok.status).toBe(200)
  expect(ok.body.income).toEqual([{ key: 'client_receipts', label: 'Client receipts', isTransfer: false }])
  expect(ok.body.expense).toEqual([
    { key: 'rent', label: 'Rent', isTransfer: false },
    { key: 'xfer', label: 'Inter-account transfer', isTransfer: true },
  ])

  const denied = await miller().get('/api/bank-statements/categories')
  expect(denied.status).toBe(403)
})

test('CSV exports carry category summary + ledger rows', () => {
  const agg = { month: '2026-07',
    accounts: [{ accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000 }],
    byCategory: { in: { client_receipts: { label: 'Client receipts', amount: 420000 } }, out: { rent: { label: 'Rent', amount: 45000 } } },
    inSum: 420000, outSum: 45000, bankNet: 375000, mflowNet: 375000, delta: 0, match: true, closingSum: 466000 }
  const sc = buildSummaryCsv(agg as any)
  expect(sc).toContain('Client receipts')
  expect(sc).toContain('420000')
  expect(sc).toContain('Closing balance')

  const lc = buildLedgerCsv([{ accountLabel: 'HDFC', lines: [
    { date: new Date('2026-07-05'), description: 'NEFT ACME', counterparty: 'Acme Foods', direction: 'in', amount: 420000, categoryLabel: 'Client receipts', isTransfer: false },
  ] }] as any)
  expect(lc.split('\n')[0]).toContain('Date,Account,Description')
  expect(lc).toContain('Acme Foods')
})

test('buildLedgerCsv neutralizes a formula-injection payload (CSV formula-injection guard)', () => {
  // An AI-parsed counterparty that is itself a spreadsheet formula must never reach Excel/Sheets
  // as a live formula — a leading apostrophe (OWASP CSV-injection defense) neutralizes it.
  const lc = buildLedgerCsv([{ accountLabel: 'HDFC', lines: [
    { date: new Date('2026-07-05'), description: 'x', counterparty: '=HYPERLINK("http://evil","x")',
      direction: 'in', amount: 100, categoryLabel: 'Misc', isTransfer: false },
  ] }] as any)
  expect(lc).toContain('"\'=HYPERLINK') // apostrophe-prefixed, then quote-escaped (cell contains , and ")
  expect(lc).not.toContain('"=HYPERLINK') // never emitted with a live leading '='
})

test('commit rejects an unknown categoryKey as untagged (not stored, not learned)', async () => {
  // Only 'client_receipts' is a registered category — 'not_a_real_category' is not.
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.bankAccounts': [{ label: 'HDFC', active: true }],
    },
  })
  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(200)

  const c = await acc().post('/api/bank-statements/commit').send({
    fileHash: r.body.fileHash, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000,
    lines: [{ index: 0, categoryKey: 'client_receipts' }, { index: 1, categoryKey: 'not_a_real_category' }],
  })
  expect(c.status).toBe(200)
  const stmt = await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any
  const rentLine = stmt.lines.find((l: any) => l.counterparty === 'Landlord')
  expect(rentLine.categoryKey).toBeNull()
  expect(rentLine.categoryLabel).toBeNull()
  expect(rentLine.isTransfer).toBe(false)
  // The bogus tag must not be learned into CounterpartyMapping for the Landlord/out pair.
  const learned = await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'landlord', direction: 'out' }).lean()
  expect(learned).toBeNull()
  // The valid tag on the other line is unaffected.
  const acmeLine = stmt.lines.find((l: any) => l.counterparty === 'Acme Foods')
  expect(acmeLine.categoryKey).toBe('client_receipts')
})

test('commit rejects an account the org has not declared (unknown_account)', async () => {
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.bankAccounts': [{ label: 'HDFC', active: true }] } })
  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(200)
  const c = await acc().post('/api/bank-statements/commit').send({
    fileHash: r.body.fileHash, month: '2026-07', accountLabel: 'Some Undeclared Account', openingBalance: 0, closingBalance: 0, lines: [],
  })
  expect(c.status).toBe(400)
  expect(c.body.error).toBe('unknown_account')
  expect(await BankStatement.countDocuments({ orgId, month: '2026-07' })).toBe(0)
})

test('commit is blocked for a deactivated account', async () => {
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.bankAccounts': [{ label: 'HDFC', active: false }] } })
  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  const c = await acc().post('/api/bank-statements/commit').send({
    fileHash: r.body.fileHash, month: '2026-07', accountLabel: 'HDFC', openingBalance: 0, closingBalance: 0, lines: [],
  })
  expect(c.status).toBe(400)
  expect(c.body.error).toBe('unknown_account')
})

test('re-upload of the same declared account overwrites — one doc, no double-count (the bug)', async () => {
  // Root-cause guard: the same account picked from the dropdown must always resolve to the SAME
  // canonical label so the {orgId, month, accountLabel} unique index overwrites the earlier upload
  // instead of spawning a second doc that double-counts the overlapping rows.
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.bankAccounts': [{ label: 'Kotak Current', active: true }],
    },
  })
  const commitOnce = async (dataBase64: string, labelVariant: string) => {
    const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64, mediaType: 'text/csv' })
    const c = await acc().post('/api/bank-statements/commit').send({
      fileHash: r.body.fileHash, month: '2026-07', accountLabel: labelVariant, openingBalance: 1000, closingBalance: 466000,
      lines: [{ index: 0, categoryKey: 'client_receipts' }],
    })
    expect(c.status).toBe(200)
  }
  // Two NEAR-duplicate uploads for the same account (different bytes → different fileHash, so the
  // identical-file dedup doesn't apply; the parser mock returns the same month/rows), with the label
  // typed in different casing each time. This exercises the canonical-label + unique-index overwrite.
  const A2_CSV = Buffer.from('date,desc,amt\n2026-07-05,NEFT ACME,420000 ').toString('base64')  // trailing space → different hash
  await commitOnce(A_CSV, 'kotak current')
  await commitOnce(A2_CSV, 'KOTAK CURRENT')
  // Exactly one committed doc, stored under the canonical declared label.
  const docs = await BankStatement.find({ orgId, month: '2026-07' }).lean() as any[]
  expect(docs).toHaveLength(1)
  expect(docs[0].accountLabel).toBe('Kotak Current')
  // The aggregate is NOT doubled — the ACME credit counts once (420000), not 840000.
  const g = await acc().get('/api/bank-statements?month=2026-07')
  expect(g.body.byCategory.in.client_receipts.amount).toBe(420000)
})

test('resolve does NOT auto-tag from the AI — parser called without a category chart', async () => {
  // Only learned CounterpartyMappings pre-tag; the parser must not receive the chart, so it can't
  // assign category guesses (which are mostly wrong).
  await Organization.updateOne({ slug: orgId }, {
    $set: { 'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }] },
  })
  ;(parseBankStatement as any).mockClear?.()
  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(200)
  // No mapping seeded for these counterparties → every line comes back untagged.
  expect(r.body.lines.every((l: any) => l.categoryKey === null)).toBe(true)
  expect(r.body.unrecognizedCategories).toEqual([])
  // The parser was invoked with (base64, mediaType) only — no third chart argument.
  const call = (parseBankStatement as any).mock.calls.at(-1)
  expect(call.length).toBe(2)
  expect(call[2]).toBeUndefined()
})

test('identical re-upload (uncommitted) is served from the parse cache — no second AI call', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: { 'settings.bankAccounts': [{ label: 'HDFC', active: true }] },
  })
  ;(parseBankStatement as any).mockClear?.()
  const first = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(first.status).toBe(200)
  expect(first.body.cached).toBe(false)
  expect((parseBankStatement as any).mock.calls).toHaveLength(1)

  // Same bytes again → cache hit, parser NOT called again, same parsed rows returned.
  const second = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(second.status).toBe(200)
  expect(second.body.cached).toBe(true)
  expect(second.body.fileHash).toBe(first.body.fileHash)
  expect(second.body.lines).toHaveLength(2)
  expect((parseBankStatement as any).mock.calls).toHaveLength(1)  // still 1 — no re-parse
})

test('re-upload of an already-committed file reopens from stored data — no re-parse, tags preserved, no duplicate', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.expenseCategories': [{ key: 'rent', label: 'Rent', active: true, isTransfer: false }],
      'settings.bankAccounts': [{ label: 'HDFC', active: true }],
    },
  })
  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  const c = await acc().post('/api/bank-statements/commit').send({
    fileHash: r.body.fileHash, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000,
    lines: [{ index: 0, categoryKey: 'client_receipts' }, { index: 1, categoryKey: 'rent' }],
  })
  expect(c.status).toBe(200)

  // Commit deleted the parse cache; a re-upload rebuilds the parse from the committed statement —
  // no AI call, tags carried forward, and it does NOT hard-block (re-uploading is legitimate).
  ;(parseBankStatement as any).mockClear?.()
  const dup = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(dup.status).toBe(200)
  expect(dup.body.cached).toBe(true)
  expect((parseBankStatement as any).mock.calls).toHaveLength(0)  // never re-parsed
  expect(dup.body.lines).toHaveLength(2)
  // The committed tags are preserved on reopen (not re-derived), so a re-commit won't lose them.
  const acme = dup.body.lines.find((l: any) => l.counterparty === 'Acme Foods')
  expect(acme.categoryKey).toBe('client_receipts')
  const rent = dup.body.lines.find((l: any) => l.counterparty === 'Landlord')
  expect(rent.categoryKey).toBe('rent')
  // The parse cache was re-seeded so a subsequent commit still works (tamper-proof amounts).
  const reseeded = await BankStatementParseCache.findOne({ orgId, fileHash: dup.body.fileHash }).lean() as any
  expect(reseeded.parsedLines).toHaveLength(2)

  // Re-committing overwrites in place — still exactly one committed doc for this account+month.
  const c2 = await acc().post('/api/bank-statements/commit').send({
    fileHash: dup.body.fileHash, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000,
    lines: dup.body.lines.map((l: any) => ({ index: l.index, categoryKey: l.categoryKey ?? '' })),
  })
  expect(c2.status).toBe(200)
  const docs = await BankStatement.find({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any[]
  expect(docs).toHaveLength(1)
})

test('re-committing a reopened (not re-parsed) file still derives correct balances — balanceAfter survives the round trip', async () => {
  // Root-cause regression: balanceAfter used to live only in the short-lived parse cache. Re-opening
  // an already-committed file (identical bytes → skip the AI re-parse) rebuilt lines WITHOUT it, so a
  // re-commit silently carried forward whatever balance had been computed the first time — including
  // a wrong one — with no way to self-correct short of uploading genuinely different bytes.
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.bankAccounts': [{ label: 'HDFC', active: true }] } })
  ;(parseBankStatement as any).mockResolvedValueOnce({
    month: '2026-07', accountLabel: 'HDFC', openingBalance: null, closingBalance: null,
    lines: [{ date: '2026-07-05', description: 'rent', counterparty: 'Landlord', direction: 'out', amount: 300, balanceAfter: 700, referenceNo: 'R1' }],
  })
  const RB_CSV = Buffer.from('reopen-balance-test').toString('base64')
  const r1 = await acc().post('/api/bank-statements/resolve').send({ dataBase64: RB_CSV, mediaType: 'text/csv' })
  await acc().post('/api/bank-statements/commit').send({ fileHash: r1.body.fileHash, accountLabel: 'HDFC', lines: [{ index: 0, categoryKey: '' }] })
  expect((await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any).openingBalance).toBe(1000)

  // Re-upload the SAME bytes: parse cache was deleted by commit, so this reopens from the committed
  // doc (no AI call) — must still carry balanceAfter forward so a re-commit re-derives the same
  // correct balance, not a silently-degraded one.
  ;(parseBankStatement as any).mockClear?.()
  const r2 = await acc().post('/api/bank-statements/resolve').send({ dataBase64: RB_CSV, mediaType: 'text/csv' })
  expect(r2.body.cached).toBe(true)
  expect((parseBankStatement as any).mock.calls).toHaveLength(0)
  const c2 = await acc().post('/api/bank-statements/commit').send({
    fileHash: r2.body.fileHash, accountLabel: 'HDFC', lines: [{ index: 0, categoryKey: '' }],
  })
  expect(c2.status).toBe(200)
  const stmt = await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any
  expect(stmt.openingBalance).toBe(1000) // still correctly derived, not silently lost/defaulted
  expect(stmt.closingBalance).toBe(700)
  expect(stmt.lines[0].balanceAfter).toBe(700) // persisted on the committed line itself
})

test('GET /accounts returns active declared accounts (inactive excluded); miller 403', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: { 'settings.bankAccounts': [
      { label: 'Kotak Current', active: true },
      { label: 'Old Closed A/c', active: false },
    ] },
  })
  const ok = await acc().get('/api/bank-statements/accounts')
  expect(ok.status).toBe(200)
  expect(ok.body.accounts).toEqual([{ label: 'Kotak Current' }])
  const denied = await miller().get('/api/bank-statements/accounts')
  expect(denied.status).toBe(403)
})

test('admin persists + dedupes bankAccounts; accountant blocked', async () => {
  const ok = await pm().patch('/api/admin/scheduling-config').send({
    bankAccounts: [{ label: 'Kotak Current', active: true }, { label: 'HDFC Savings', active: false }],
  })
  expect(ok.status).toBe(200)
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  expect(org.settings.bankAccounts).toEqual([
    { label: 'Kotak Current', active: true },
    { label: 'HDFC Savings', active: false },
  ])
  // Case-insensitive duplicate label is rejected.
  const dup = await pm().patch('/api/admin/scheduling-config').send({
    bankAccounts: [{ label: 'Kotak Current' }, { label: 'kotak current' }],
  })
  expect(dup.status).toBe(400)
  expect(dup.body.error).toBe('invalid_accounts')
  // A blank label is rejected.
  const blank = await pm().patch('/api/admin/scheduling-config').send({ bankAccounts: [{ label: '  ' }] })
  expect(blank.status).toBe(400)
  // Accountant may not edit org settings.
  const denied = await acc().patch('/api/admin/scheduling-config').send({ bankAccounts: [] })
  expect(denied.status).toBe(403)
})

test('deriveMonthlyBalances computes per-month opening/closing from the balanceAfter chain', () => {
  const lines = [
    { date: '2026-07-30', direction: 'in' as const, amount: 100, balanceAfter: 1100 },   // July: opening = 1100 - 100 = 1000
    { date: '2026-08-02', direction: 'out' as const, amount: 50, balanceAfter: 1050 },   // Aug opening inherits July's last balanceAfter (1100)
    { date: '2026-08-05', direction: 'in' as const, amount: 200, balanceAfter: 1250 },   // Aug closing = its own last balanceAfter
  ]
  const result = deriveMonthlyBalances(lines, null, null)
  expect(result.get('2026-07')).toEqual({ opening: 1000, closing: 1100 })
  expect(result.get('2026-08')).toEqual({ opening: 1100, closing: 1250 })
})

test('deriveMonthlyBalances uses time-of-day, not array position, to find a busy day\'s true first/last row', () => {
  // Mimics a real bank export: rows for the SAME day, listed NEWEST-FIRST (as Kotak does), each with
  // a full timestamp. The day's true first transaction (08:36) is last in this array, and its true
  // last transaction (20:52) is first — a date-only sort would tie every row and (being stable) keep
  // this newest-first order, handing "opening" to the wrong row entirely.
  const lines = [
    { date: '2026-08-01T20:52:00', direction: 'out' as const, amount: 500, balanceAfter: 9000 },
    { date: '2026-08-01T18:51:00', direction: 'in' as const, amount: 200, balanceAfter: 9500 },
    { date: '2026-08-01T08:36:00', direction: 'in' as const, amount: 300, balanceAfter: 9300 }, // true first row of the day
  ]
  const result = deriveMonthlyBalances(lines, null, null)
  // Opening = the true-earliest row's balanceAfter (9300) minus its credit (300) = 9000.
  expect(result.get('2026-08')).toEqual({ opening: 9000, closing: 9000 })
})

test('deriveMonthlyBalances falls back to the file-level balances when no row has a running balance', () => {
  const lines = [
    { date: '2026-07-05', direction: 'in' as const, amount: 100, balanceAfter: null },
    { date: '2026-07-07', direction: 'out' as const, amount: 50, balanceAfter: null },
  ]
  const result = deriveMonthlyBalances(lines, 1000, 1050)
  expect(result.get('2026-07')).toEqual({ opening: 1000, closing: 1050 })
})

test('transactionKey prefers referenceNo over content, so counterparty-text drift does not break matching', () => {
  const withRef = { date: '2026-07-05', direction: 'in', amount: 100, counterparty: 'Acme', referenceNo: 'UTR123' }
  const differentTextSameRef = { date: '2026-07-05', direction: 'in', amount: 100, counterparty: 'Acme Corp Pvt Ltd', referenceNo: 'utr123' }
  const noRef = { date: '2026-07-05', direction: 'in', amount: 100, counterparty: 'Acme', referenceNo: null }
  expect(transactionKey(withRef)).toBe(transactionKey(differentTextSameRef)) // same ref (case-insensitive) → same key despite different counterparty text
  expect(transactionKey(withRef)).not.toBe(transactionKey(noRef))            // no ref → falls back to content key, which differs
})

test('commit splits one file across the months each line\'s own date falls in, with per-month balances', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.expenseCategories': [{ key: 'rent', label: 'Rent', active: true, isTransfer: false }],
      'settings.bankAccounts': [{ label: 'HDFC', active: true }],
    },
  })
  ;(parseBankStatement as any).mockResolvedValueOnce({
    month: '2026-08', accountLabel: 'HDFC', openingBalance: null, closingBalance: null,
    lines: [
      { date: '2026-07-30', description: 'stray row', counterparty: 'Old Vendor', direction: 'out', amount: 100, balanceAfter: 900, referenceNo: 'R1' },
      { date: '2026-08-01', description: 'salary', counterparty: 'Employer', direction: 'in', amount: 500, balanceAfter: 1400, referenceNo: 'R2' },
      { date: '2026-08-03', description: 'rent', counterparty: 'Landlord', direction: 'out', amount: 200, balanceAfter: 1200, referenceNo: 'R3' },
    ],
  })
  const SPLIT_CSV = Buffer.from('split-test-1').toString('base64')
  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: SPLIT_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(200)

  // No "month" in the request at all — the server derives it per line.
  const c = await acc().post('/api/bank-statements/commit').send({
    fileHash: r.body.fileHash, accountLabel: 'HDFC',
    lines: r.body.lines.map((l: any) => ({ index: l.index, categoryKey: '' })),
  })
  expect(c.status).toBe(200)
  expect(c.body.statements.map((s: any) => s.month)).toEqual(['2026-07', '2026-08'])
  expect(c.body.statements.map((s: any) => s.lineCount)).toEqual([1, 2])

  const july = await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any
  expect(july.lines).toHaveLength(1)
  expect(july.openingBalance).toBe(1000) // derived: 900 balanceAfter + 100 (this row was a debit)
  expect(july.closingBalance).toBe(900)

  const august = await BankStatement.findOne({ orgId, month: '2026-08', accountLabel: 'HDFC' }).lean() as any
  expect(august.lines).toHaveLength(2)
  expect(august.openingBalance).toBe(900)   // inherited from July's last running balance
  expect(august.closingBalance).toBe(1200)  // August's own last row's running balance
})

test('commit inherits a tag by referenceNo from an existing statement when a re-upload has a different file hash', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.expenseCategories': [{ key: 'rent', label: 'Rent', active: true, isTransfer: false }],
      'settings.bankAccounts': [{ label: 'HDFC', active: true }],
    },
  })
  ;(parseBankStatement as any).mockResolvedValueOnce({
    month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 800,
    lines: [{ date: '2026-07-07', description: 'RENT', counterparty: 'Landlord', direction: 'out', amount: 200, balanceAfter: 800, referenceNo: 'REF-99' }],
  })
  const FIRST_CSV = Buffer.from('first-upload').toString('base64')
  const r1 = await acc().post('/api/bank-statements/resolve').send({ dataBase64: FIRST_CSV, mediaType: 'text/csv' })
  await acc().post('/api/bank-statements/commit').send({
    fileHash: r1.body.fileHash, accountLabel: 'HDFC', lines: [{ index: 0, categoryKey: 'rent' }],
  })
  expect((await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any).lines[0].categoryKey).toBe('rent')

  // A DIFFERENT file (different hash — e.g. a re-export) carrying the SAME reference number but
  // slightly different counterparty text, as a fresh AI transcription might produce.
  ;(parseBankStatement as any).mockResolvedValueOnce({
    month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 800,
    lines: [{ date: '2026-07-07', description: 'RENT', counterparty: 'Landlord Pvt Ltd', direction: 'out', amount: 200, balanceAfter: 800, referenceNo: 'REF-99' }],
  })
  const SECOND_CSV = Buffer.from('second-upload-different-bytes').toString('base64')
  const r2 = await acc().post('/api/bank-statements/resolve').send({ dataBase64: SECOND_CSV, mediaType: 'text/csv' })
  expect(r2.body.fileHash).not.toBe(r1.body.fileHash)
  // Committed WITHOUT re-tagging — must inherit the rent tag via referenceNo, not lose it.
  const c2 = await acc().post('/api/bank-statements/commit').send({
    fileHash: r2.body.fileHash, accountLabel: 'HDFC', lines: [{ index: 0, categoryKey: '' }],
  })
  expect(c2.status).toBe(200)
  const secondDoc = await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any
  expect(secondDoc.lines[0].categoryKey).toBe('rent')
})

test('resolve reopening a file whose lines were split across multiple committed months preserves every tag', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.expenseCategories': [{ key: 'rent', label: 'Rent', active: true, isTransfer: false }],
      'settings.bankAccounts': [{ label: 'HDFC', active: true }],
    },
  })
  ;(parseBankStatement as any).mockResolvedValueOnce({
    month: '2026-08', accountLabel: 'HDFC', openingBalance: null, closingBalance: null,
    lines: [
      { date: '2026-07-30', description: 'old', counterparty: 'Old Vendor', direction: 'out', amount: 100, balanceAfter: 900, referenceNo: 'X1' },
      { date: '2026-08-01', description: 'salary', counterparty: 'Employer', direction: 'in', amount: 500, balanceAfter: 1400, referenceNo: 'X2' },
    ],
  })
  const SPLIT_CSV2 = Buffer.from('split-test-2').toString('base64')
  const r1 = await acc().post('/api/bank-statements/resolve').send({ dataBase64: SPLIT_CSV2, mediaType: 'text/csv' })
  await acc().post('/api/bank-statements/commit').send({
    fileHash: r1.body.fileHash, accountLabel: 'HDFC',
    lines: [{ index: 0, categoryKey: 'rent' }, { index: 1, categoryKey: 'client_receipts' }],
  })
  expect(await BankStatement.countDocuments({ orgId, fileHash: r1.body.fileHash })).toBe(2)

  // Re-resolve the identical bytes — must find BOTH split docs and preserve both tags, no re-parse.
  ;(parseBankStatement as any).mockClear?.()
  const r2 = await acc().post('/api/bank-statements/resolve').send({ dataBase64: SPLIT_CSV2, mediaType: 'text/csv' })
  expect(r2.status).toBe(200)
  expect(r2.body.cached).toBe(true)
  expect((parseBankStatement as any).mock.calls).toHaveLength(0)
  expect(r2.body.lines).toHaveLength(2)
  const old = r2.body.lines.find((l: any) => l.counterparty === 'Old Vendor')
  const emp = r2.body.lines.find((l: any) => l.counterparty === 'Employer')
  expect(old.categoryKey).toBe('rent')
  expect(emp.categoryKey).toBe('client_receipts')
})

test('commit falls back to the same account\'s previous month closing balance when this file has no derivable opening', async () => {
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.bankAccounts': [{ label: 'HDFC', active: true }] } })

  // July: a normal single-month file with an explicit closing balance but no running-balance column.
  ;(parseBankStatement as any).mockResolvedValueOnce({
    month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 700,
    lines: [{ date: '2026-07-05', description: 'rent', counterparty: 'Landlord', direction: 'out', amount: 300, balanceAfter: null, referenceNo: null }],
  })
  const JULY_CSV = Buffer.from('july-file').toString('base64')
  const rJuly = await acc().post('/api/bank-statements/resolve').send({ dataBase64: JULY_CSV, mediaType: 'text/csv' })
  await acc().post('/api/bank-statements/commit').send({ fileHash: rJuly.body.fileHash, accountLabel: 'HDFC', lines: [{ index: 0, categoryKey: '' }] })
  expect((await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any).closingBalance).toBe(700)

  // August: a file with NEITHER an explicit opening balance NOR a running-balance column to derive
  // one from — must fall back to July's committed closing (700), not silently default to 0.
  ;(parseBankStatement as any).mockResolvedValueOnce({
    month: '2026-08', accountLabel: 'HDFC', openingBalance: null, closingBalance: 900,
    lines: [{ date: '2026-08-05', description: 'sale', counterparty: 'Customer', direction: 'in', amount: 200, balanceAfter: null, referenceNo: null }],
  })
  const AUG_CSV = Buffer.from('august-file').toString('base64')
  const rAug = await acc().post('/api/bank-statements/resolve').send({ dataBase64: AUG_CSV, mediaType: 'text/csv' })
  await acc().post('/api/bank-statements/commit').send({ fileHash: rAug.body.fileHash, accountLabel: 'HDFC', lines: [{ index: 0, categoryKey: '' }] })
  const august = await BankStatement.findOne({ orgId, month: '2026-08', accountLabel: 'HDFC' }).lean() as any
  expect(august.openingBalance).toBe(700) // inherited from July's closing, not 0
  expect(august.closingBalance).toBe(900)
})

test('a file adds to the month: it replaces only the days it covers, keeping earlier and later uploads (tags too)', async () => {
  // Statements come in weekly pieces (a whole month is too big to read). July already holds 1 Jul (tagged), 6 Jul and
  // 20 Jul; this file covers 5–7 Jul.
  await Organization.updateOne({ slug: orgId }, { $set: {
    'settings.bankAccounts': [{ label: 'HDFC', active: true }],
    'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
  } })
  await BankStatement.create({ orgId, month: '2026-07', accountLabel: 'HDFC', status: 'committed', uploadedBy: 'acc', openingBalance: 500, closingBalance: 999, lines: [
    { date: new Date('2026-07-01'), description: 'NEFT IN426281 FIRSTCLUB', direction: 'in', amount: 7468.88, categoryKey: 'client_receipts', categoryLabel: 'Client receipts' },
    { date: new Date('2026-07-06'), description: 'NEFT ACME (old read)', direction: 'in', amount: 420000 },
    { date: new Date('2026-07-20'), description: 'RENT', direction: 'out', amount: 45000 },
  ], totalsByCategory: { in: { client_receipts: 7468.88 }, out: {} } })
  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  const c = await acc().post('/api/bank-statements/commit').send({ fileHash: r.body.fileHash, accountLabel: 'HDFC', lines: [{ index: 0, categoryKey: 'client_receipts' }] })
  expect(c.status).toBe(200)
  expect(c.body.statements).toEqual([expect.objectContaining({ month: '2026-07', lineCount: 4, added: 2, kept: 2 })])
  const st = await BankStatement.findOne({ orgId, month: '2026-07' }).lean() as any
  // 1 Jul and 20 Jul kept (1 Jul still tagged); the old 6 Jul read is replaced by this file's 5 and 7 Jul.
  expect(st.lines.map((l: any) => [new Date(l.date).toISOString().slice(0, 10), l.description, l.categoryKey ?? null])).toEqual([
    ['2026-07-01', 'NEFT IN426281 FIRSTCLUB', 'client_receipts'],
    ['2026-07-05', 'NEFT ACME', 'client_receipts'],
    ['2026-07-07', 'RENT', null],
    ['2026-07-20', 'RENT', null],
  ])
  expect(st.totalsByCategory.in.client_receipts).toBe(427468.88)
  // Kept pieces on both sides: the month still opens and closes where the earlier upload said.
  expect([st.openingBalance, st.closingBalance]).toEqual([500, 999])

  // Uploading the same file again replaces the same days — nothing doubles.
  const r2 = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  await acc().post('/api/bank-statements/commit').send({ fileHash: r2.body.fileHash, accountLabel: 'HDFC', lines: [] })
  expect((await BankStatement.findOne({ orgId, month: '2026-07' }).lean() as any).lines).toHaveLength(4)
})

test('a payment that settles a reimbursement claim is tagged from the claim; saved tags win; it never trains the payee', async () => {
  const cat = (key: string) => ({ key, label: key, active: true, isTransfer: false })
  await Organization.updateOne({ slug: orgId }, { $set: {
    'settings.expenseCategories': ['salary', 'travel', 'consumables', 'reimbursement', 'inward_logistics'].map(cat),
    'settings.bankAccounts': [{ label: 'HDFC', active: true }],
  } })
  const ReimbursementClaim = (await import('./models/ReimbursementClaim')).default
  const claim = (total: number, lines: [string, number][]) => ReimbursementClaim.create({ orgId, submittedBy: 's', submittedByName: 'Sonu', createdBy: 's', status: 'paid', total, createdAt: new Date('2026-07-09'), paidAt: new Date('2026-07-10'),
    lines: lines.map(([categoryKey, amount]) => ({ categoryKey, categoryLabel: categoryKey, amount, expenseDate: new Date('2026-07-08') })) })
  await claim(360, [['travel', 360]]); await claim(941, [['travel', 337], ['consumables', 604]])
  await CounterpartyMapping.create({ orgId, counterpartyKey: 'sonu yadhav', direction: 'out', categoryKey: 'salary', categoryLabel: 'salary', updatedBy: 'u' })
  const row = (date: string, amount: number, referenceNo: string) => ({ date, description: `NEFT-SONU YADHAV-CMS344265940${referenceNo}`, counterparty: 'SONU YADHAV', direction: 'out', amount, referenceNo })
  const file = (lines: any[]) => (parseBankStatement as any).mockResolvedValueOnce({ month: '2026-07', accountLabel: 'HDFC', openingBalance: 0, closingBalance: 0, lines })
  const upload = async (name: string) => (await acc().post('/api/bank-statements/resolve').send({ dataBase64: Buffer.from(name).toString('base64'), mediaType: 'text/csv' })).body
  const week = [row('2026-07-07', 23800, '0001'), row('2026-07-10', 360, '0002'), row('2026-07-11', 941, '0003')]

  file(week)
  const a = await upload('week')
  expect(a.lines.map((l: any) => l.categoryKey)).toEqual(['salary', 'travel', 'reimbursement'])   // mixed claim → Reimbursement
  // a person changes one by hand, then saves
  await acc().post('/api/bank-statements/commit').send({ fileHash: a.fileHash, accountLabel: 'HDFC', lines: a.lines.map((l: any) => ({ index: l.index, categoryKey: l.amount === 941 ? 'inward_logistics' : l.categoryKey })) })
  expect((await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'sonu yadhav' }).lean() as any).categoryKey).toBe('salary')

  // a new file over the same days keeps what was saved, and the settled claim is not used again
  file([...week, row('2026-07-14', 360, '0004')])
  const b = await upload('week plus one day')
  expect(b.lines.map((l: any) => l.categoryKey)).toEqual(['salary', 'travel', 'inward_logistics', 'salary'])

  // retagging on the saved statement does not train the payee either
  const doc = await BankStatement.findOne({ orgId, month: '2026-07' }).lean() as any
  const i = doc.lines.findIndex((l: any) => l.amount === 360)
  await acc().patch(`/api/bank-statements/${doc._id}/lines`).send({ lines: [{ index: i, categoryKey: 'consumables' }] })
  expect((await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'sonu yadhav' }).lean() as any).categoryKey).toBe('salary')
})
