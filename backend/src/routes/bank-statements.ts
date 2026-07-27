import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { pdfHash } from '../services/poDedup'
import { parseBankStatement } from '../services/bankStatementParse'
import { computeMonthAggregate } from '../services/bankStatementAggregate'
import { buildSummaryCsv, buildLedgerCsv, streamSummaryPdf, streamLedgerPdf } from '../services/bankStatementExport'
import BankStatement from '../models/BankStatement'
import CounterpartyMapping from '../models/CounterpartyMapping'
import BankStatementParseCache from '../models/BankStatementParseCache'
import Organization from '../models/Organization'

const router = Router()
const cpKey = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase()

// Phase 1: parse once, cache the parse (authoritative for commit), pre-apply remembered mappings.
router.post('/resolve', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  const mediaType = req.body?.mediaType === 'application/pdf' ? 'application/pdf' : 'text/csv'
  const fileUrl = typeof req.body?.fileUrl === 'string' ? req.body.fileUrl : null
  if (!dataBase64) return res.status(400).json({ error: 'no_file' })
  if (fileUrl && !fileUrl.includes(`/bank-statements%2F${orgId}%2F`) && !fileUrl.includes(`/bank-statements/${orgId}/`)) {
    return res.status(400).json({ error: 'bad_file_url' })
  }
  const fileHash = pdfHash(dataBase64)
  try {
    // Dedup #1 — this exact file is ALREADY COMMITTED. Byte-identical bytes → same fileHash. Don't
    // re-run the AI parse (no token burn) and don't invite a duplicate: send the operator to the
    // View and Tag section to edit the committed statement instead.
    const committed = await BankStatement.findOne({ orgId, fileHash }).select('month accountLabel').lean() as any
    if (committed) {
      return res.status(409).json({ error: 'already_committed', month: committed.month ?? null, accountLabel: committed.accountLabel ?? null })
    }

    // Load the org's category labels so learned mappings can be shown with their human label.
    // We deliberately do NOT pass the chart to the parser: AI-assigned category guesses are mostly
    // wrong, so the parse only extracts raw rows and we pre-tag EXCLUSIVELY from what the system has
    // already learned from past human tagging (CounterpartyMapping). Everything else stays untagged.
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
    const income = (org?.settings?.incomeCategories ?? []).filter((c: any) => c.active !== false).map((c: any) => ({ key: c.key, label: c.label }))
    const expense = (org?.settings?.expenseCategories ?? []).filter((c: any) => c.active !== false).map((c: any) => ({ key: c.key, label: c.label }))
    const labelByKey = new Map<string, string>()
    for (const c of [...income, ...expense]) labelByKey.set(c.key, c.label)

    // Dedup #2 — an uncommitted parse of this exact file is still cached (within the 7d TTL). Serve it
    // and SKIP the AI call. Refresh the file link + TTL so the cache tracks this latest upload and
    // stays alive through the review. Mappings/labels are re-applied fresh below, so a cache hit still
    // reflects anything the operator has taught since the original parse.
    const cached = await BankStatementParseCache.findOne({ orgId, fileHash }).lean() as any
    const fromCache = !!cached
    const parsed = cached
      ? { month: cached.month, accountLabel: cached.accountLabel, openingBalance: cached.openingBalance, closingBalance: cached.closingBalance, lines: cached.parsedLines ?? [] }
      : await parseBankStatement(dataBase64, mediaType)
    await BankStatementParseCache.updateOne({ orgId, fileHash }, { $set: {
      fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance,
      parsedLines: parsed.lines, createdAt: new Date(),
    } }, { upsert: true })
    // Pre-apply the tag per line ONLY from a remembered (counterparty, direction) mapping learned
    // from past human tagging. No AI/source-column auto-tagging — unmatched lines stay untagged for
    // the human to tag, which in turn teaches new mappings on commit.
    const maps = await CounterpartyMapping.find({ orgId }).lean() as any[]
    const byKey = new Map(maps.map(m => [`${m.counterpartyKey}|${m.direction}`, m]))
    const lines = (parsed.lines as any[]).map((l: any, index: number) => {
      const m = byKey.get(`${cpKey(l.counterparty)}|${l.direction}`)
      const categoryKey = m?.categoryKey ?? null
      const categoryLabel = categoryKey ? (labelByKey.get(categoryKey) ?? m?.categoryLabel ?? null) : null
      return { index, ...l, categoryKey, categoryLabel }
    })
    res.json({ fileHash, fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance, lines,
      unrecognizedCategories: [], cached: fromCache })
  } catch (err) {
    console.error('[bank-statement resolve]', err)
    res.status(400).json({ error: classifyParseError(err) })
  }
})

// Turn a parse exception into an operator-facing code. A billing/usage block from Anthropic is an
// office-must-act problem (top up credits / raise the limit) that retrying can't fix, so it gets its
// own code; a token-limit truncation means "split the statement"; everything else is a generic fail.
function classifyParseError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (msg.includes('credit balance') || msg.includes('usage limit') || msg.includes('billing') || msg.includes('quota')) return 'ai_unavailable'
  if (msg.includes('token limit') || msg.includes('too large')) return 'statement_too_large'
  return 'statement_parse_failed'
}

// Phase 2: commit reviewed rows. Amounts/dates come from the CACHE (not body) → tamper-proof.
router.post('/commit', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const fileHash = String(req.body?.fileHash ?? '')
  const month = /^\d{4}-\d{2}$/.test(String(req.body?.month)) ? String(req.body.month) : ''
  const accountLabel = String(req.body?.accountLabel ?? '').trim().slice(0, 120)
  if (!fileHash || !month || !accountLabel) return res.status(400).json({ error: 'bad_request' })
  try {
    const cached = await BankStatementParseCache.findOne({ orgId, fileHash }).lean() as any
    if (!cached) return res.status(409).json({ error: 'parse_expired' })
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
    const isTest = org?.settings?.mode === 'pilot'
    // The account must be one the org has declared (active) — enforced server-side so a re-upload of
    // the same account always resolves to the same canonical label, and the {orgId, month, label}
    // unique index overwrites rather than creating a second doc (which double-counts the overlap).
    const declaredAccount = (org?.settings?.bankAccounts ?? [])
      .find((a: any) => a.active !== false && String(a.label).toLowerCase() === accountLabel.toLowerCase())
    if (!declaredAccount) return res.status(400).json({ error: 'unknown_account' })
    const canonicalLabel = String(declaredAccount.label)
    // Category chart for isTransfer lookup (income + expense).
    const cats = new Map<string, { label: string; isTransfer: boolean }>()
    for (const c of (org?.settings?.incomeCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })
    for (const c of (org?.settings?.expenseCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })

    const tagByIndex = new Map<number, string>()
    for (const t of (Array.isArray(req.body?.lines) ? req.body.lines : [])) {
      if (Number.isInteger(t?.index) && typeof t?.categoryKey === 'string') tagByIndex.set(t.index, t.categoryKey)
    }
    // Build lines from CACHE; only the category comes from the body.
    const lines = (cached.parsedLines as any[]).map((p, index) => {
      const rawKey = tagByIndex.get(index) ?? null
      const cat = rawKey ? cats.get(rawKey) : undefined
      // An unrecognized categoryKey is treated as untagged — never stored or learned.
      const categoryKey = cat ? rawKey : null
      return {
        date: p.date ? new Date(p.date) : null, description: p.description ?? '',
        counterparty: p.counterparty ?? null, direction: p.direction, amount: p.amount,
        categoryKey, categoryLabel: cat?.label ?? null, isTransfer: cat?.isTransfer ?? false, source: 'parsed',
      }
    })
    // Server-recomputed per-category totals.
    const totalsByCategory: any = { in: {}, out: {} }
    for (const l of lines) {
      if (!l.categoryKey) continue
      const side = totalsByCategory[l.direction]
      side[l.categoryKey] = Math.round(((side[l.categoryKey] ?? 0) + l.amount) * 100) / 100
    }
    const opening = Number(cached.openingBalance) || 0, closing = Number(cached.closingBalance) || 0
    const stmt = await BankStatement.findOneAndUpdate(
      { orgId, month, accountLabel: canonicalLabel },
      { $set: { openingBalance: opening, closingBalance: closing, status: 'committed',
        fileUrl: cached.fileUrl ?? null, fileHash, lines, totalsByCategory, uploadedBy: res.locals.uid, isTest } },
      { upsert: true, new: true },
    )
    // Learn mappings from the confirmed tags.
    for (const l of lines) {
      if (!l.categoryKey || !l.counterparty) continue
      await CounterpartyMapping.updateOne(
        { orgId, counterpartyKey: cpKey(l.counterparty), direction: l.direction },
        { $set: { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel ?? '', updatedBy: res.locals.uid } },
        { upsert: true },
      )
    }
    await BankStatementParseCache.deleteOne({ orgId, fileHash })
    res.json({ ok: true, id: stmt._id })
  } catch (err) {
    console.error('[bank-statement commit]', err)
    res.status(400).json({ error: 'statement_commit_failed' })
  }
})

// Month view: committed statements + aggregate + sanity line.
router.get('/', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : ''
  if (!month) return res.status(400).json({ error: 'bad_month' })
  const agg = await computeMonthAggregate(res.locals.orgId, month)
  res.json(agg)
})

// Exports: summary or ledger, as CSV or PDF, for the given month.
router.get('/export', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : ''
  const kind = req.query.kind === 'ledger' ? 'ledger' : 'summary'
  const format = req.query.format === 'pdf' ? 'pdf' : 'csv'
  if (!month) return res.status(400).json({ error: 'bad_month' })
  if (kind === 'summary') {
    const agg = await computeMonthAggregate(res.locals.orgId, month)
    if (format === 'pdf') return streamSummaryPdf(res, agg)
    res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', `attachment; filename="statement-${month}-summary.csv"`)
    return res.send(buildSummaryCsv(agg))
  }
  const stmts = await BankStatement.find({ orgId: res.locals.orgId, month, status: 'committed' }).lean()
  if (format === 'pdf') return streamLedgerPdf(res, month, stmts as any[])
  res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', `attachment; filename="statement-${month}-ledger.csv"`)
  res.send(buildLedgerCsv(stmts as any[]))
})

// Category chart for the line-tagging UI. Money-gated (not requirePlantManager, unlike
// /admin/scheduling-config) so the accountant role — which can commit/retag statements — can
// actually populate the category dropdowns. Registered BEFORE GET /:id so 'categories' isn't
// swallowed as an :id.
router.get('/categories', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const org = await Organization.findOne({ slug: res.locals.orgId }).select('settings').lean() as any
  const shape = (c: any) => ({ key: c.key, label: c.label, isTransfer: !!c.isTransfer })
  const income = (org?.settings?.incomeCategories ?? []).filter((c: any) => c.active !== false).map(shape)
  const expense = (org?.settings?.expenseCategories ?? []).filter((c: any) => c.active !== false).map(shape)
  res.json({ income, expense })
})

// Declared bank accounts for the upload dropdown (active only). Registered BEFORE GET /:id so
// 'accounts' isn't swallowed as an :id.
router.get('/accounts', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const org = await Organization.findOne({ slug: res.locals.orgId }).select('settings.bankAccounts').lean() as any
  const accounts = (org?.settings?.bankAccounts ?? []).filter((a: any) => a.active !== false).map((a: any) => ({ label: a.label }))
  res.json({ accounts })
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const s = await BankStatement.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean()
  if (!s) return res.status(404).json({ error: 'not_found' })
  res.json({ statement: s })
})

// Retag lines on an already-committed statement (re-derive totals + refresh mappings).
router.patch('/:id/lines', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  try {
    const s = await BankStatement.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!s) return res.status(404).json({ error: 'not_found' })
    const org = await Organization.findOne({ slug: res.locals.orgId }).select('settings').lean() as any
    const cats = new Map<string, { label: string; isTransfer: boolean }>()
    for (const c of (org?.settings?.incomeCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })
    for (const c of (org?.settings?.expenseCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })
    const tagByIndex = new Map<number, string>()
    for (const t of (Array.isArray(req.body?.lines) ? req.body.lines : [])) {
      if (Number.isInteger(t?.index) && typeof t?.categoryKey === 'string') tagByIndex.set(t.index, t.categoryKey)
    }
    const lines = (s.get('lines') as any[]).map((l, index) => {
      if (!tagByIndex.has(index)) return l
      const rawKey = tagByIndex.get(index)!
      const cat = cats.get(rawKey)
      // An unrecognized categoryKey is treated as untagged — never stored or learned.
      const categoryKey = cat ? rawKey : null
      return { ...(l.toObject ? l.toObject() : l), categoryKey, categoryLabel: cat?.label ?? null, isTransfer: cat?.isTransfer ?? false }
    })
    const totalsByCategory: any = { in: {}, out: {} }
    for (const l of lines) { if (!l.categoryKey) continue; const side = totalsByCategory[l.direction]; side[l.categoryKey] = Math.round(((side[l.categoryKey] ?? 0) + l.amount) * 100) / 100 }
    s.set('lines', lines); s.set('totalsByCategory', totalsByCategory)
    await s.save()
    for (const l of lines) {
      if (!l.categoryKey || !l.counterparty) continue
      await CounterpartyMapping.updateOne({ orgId: res.locals.orgId, counterpartyKey: cpKey(l.counterparty), direction: l.direction },
        { $set: { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel ?? '', updatedBy: res.locals.uid } }, { upsert: true })
    }
    res.json({ ok: true })
  } catch (err) { console.error('[bank-statement retag]', err); res.status(400).json({ error: 'statement_retag_failed' }) }
})

// Handshake: re-zero cash-on-hand to the summed closing balances for the month.
router.post('/handshake', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : ''
  if (!month) return res.status(400).json({ error: 'bad_month' })
  const stmts = await BankStatement.find({ orgId: res.locals.orgId, month, status: 'committed' }).select('closingBalance').lean() as any[]
  if (!stmts.length) return res.status(409).json({ error: 'no_statements' })
  const closingSum = Math.round(stmts.reduce((s, x) => s + (Number(x.closingBalance) || 0), 0) * 100) / 100
  const start = new Date(`${month}-01T00:00:00.000Z`)
  const asOf = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)) // last day of month at 00:00:00Z
  await Organization.findOneAndUpdate({ slug: res.locals.orgId },
    { $set: { 'settings.cashOnHand': closingSum, 'settings.cashOnHandAsOf': asOf } })
  res.json({ ok: true, cashOnHand: closingSum, asOf: asOf.toISOString() })
})

export default router
