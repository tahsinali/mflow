import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { pdfHash } from '../services/poDedup'
import { parseBankStatement } from '../services/bankStatementParse'
import { transactionKey, deriveMonthlyBalances, sortChronologically } from '../services/bankStatementSplit'
import { computeMonthAggregate } from '../services/bankStatementAggregate'
import { buildSummaryCsv, buildLedgerCsv, streamSummaryPdf, streamLedgerPdf } from '../services/bankStatementExport'
import BankStatement from '../models/BankStatement'
import CounterpartyMapping from '../models/CounterpartyMapping'
import BankStatementParseCache from '../models/BankStatementParseCache'
import Organization from '../models/Organization'
import { isOrgStorageFileUrl } from '../services/photos'
import { tagsFromClaims, rowKey, REIMBURSEMENT_KEY } from '../services/reimbursementPay'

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
  if (fileUrl && !isOrgStorageFileUrl(fileUrl, 'bank-statements', orgId)) {
    return res.status(400).json({ error: 'bad_file_url' })
  }
  const fileHash = pdfHash(dataBase64)
  try {
    // Load the org's category labels so learned mappings can be shown with their human label.
    // We deliberately do NOT pass the chart to the parser: AI-assigned category guesses are mostly
    // wrong, so the parse only extracts raw rows and we pre-tag EXCLUSIVELY from what the system has
    // already learned from past human tagging (CounterpartyMapping). Everything else stays untagged.
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
    const income = (org?.settings?.incomeCategories ?? []).filter((c: any) => c.active !== false).map((c: any) => ({ key: c.key, label: c.label }))
    const expense = (org?.settings?.expenseCategories ?? []).filter((c: any) => c.active !== false).map((c: any) => ({ key: c.key, label: c.label }))
    const labelByKey = new Map<string, string>()
    for (const c of [...income, ...expense]) labelByKey.set(c.key, c.label)

    // Skip the AI parse (no token burn) whenever we've seen this EXACT file (byte-identical fileHash)
    // before, from either source — and still let the upload proceed (re-uploading to replace/re-review
    // a statement is legitimate; we never hard-block it):
    //   (a) a still-cached uncommitted parse (within the 7d TTL), or
    //   (b) already-committed statement(s) → rebuild the parse from stored rows AND carry existing tags
    //       forward, so re-committing overwrites in place without losing tagging. A single file can now
    //       span several committed docs (one per month its lines fell in), so this is a find(), not a
    //       findOne() — and tags are carried by transaction identity (ref no / content), not position,
    //       since there's no single original row order to index into once a file's been split.
    // Only a genuinely-new file falls through to parseBankStatement.
    const cached = await BankStatementParseCache.findOne({ orgId, fileHash }).lean() as any
    const committedDocs = cached ? [] : await BankStatement.find({ orgId, fileHash })
      .select('month accountLabel openingBalance closingBalance lines').lean() as any[]
    const fromStored = !!(cached || committedDocs.length)
    // Tags to preserve by transaction identity when reopening committed statement(s) (empty otherwise
    // → tag from learned mappings below, same as a fresh parse).
    const committedTagsByKey = new Map<string, string>()
    const savedTagsByKey = new Map<string, string>()
    let parsed: { month: any; accountLabel: any; openingBalance: any; closingBalance: any; lines: any[] }
    if (cached) {
      parsed = { month: cached.month, accountLabel: cached.accountLabel, openingBalance: cached.openingBalance, closingBalance: cached.closingBalance, lines: cached.parsedLines ?? [] }
    } else if (committedDocs.length) {
      const allLines = sortChronologically(committedDocs.flatMap(d => (d.lines ?? []) as any[]).map(l => ({ ...l, date: l.date ? new Date(l.date).toISOString() : null })))
      parsed = {
        month: committedDocs[0].month, accountLabel: committedDocs[0].accountLabel,
        openingBalance: committedDocs[0].openingBalance, closingBalance: committedDocs[0].closingBalance,
        lines: allLines.map(l => ({
          date: l.date ? new Date(l.date).toISOString() : null, description: l.description ?? '', counterparty: l.counterparty ?? null,
          direction: l.direction, amount: l.amount, referenceNo: l.referenceNo ?? null, balanceAfter: l.balanceAfter ?? null,
        })),
      }
      for (const l of allLines) {
        if (!l.categoryKey) continue
        committedTagsByKey.set(transactionKey({ date: l.date ? new Date(l.date).toISOString() : null, direction: l.direction, amount: l.amount, counterparty: l.counterparty, description: l.description, referenceNo: l.referenceNo }), l.categoryKey)
      }
    } else {
      parsed = await parseBankStatement(dataBase64, mediaType)
    }
    // (Re)seed the parse cache so amounts/dates stay tamper-proof for a subsequent commit and the TTL
    // tracks this latest upload.
    await BankStatementParseCache.updateOne({ orgId, fileHash }, { $set: {
      fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance,
      parsedLines: parsed.lines, createdAt: new Date(),
    } }, { upsert: true })
    // Tag each line, first that applies: (1) the tag already saved on this same transaction, whether the file is a
    // reopened one or a new file covering days already in — a person reviewed it; (2) for a payment that settles
    // someone's reimbursement claim, the category entered on the claim; (3) the remembered (counterparty, direction)
    // mapping. No AI auto-tagging — the rest stay untagged for the human to tag.
    if (!committedTagsByKey.size) {
      const months = [...new Set((parsed.lines as any[]).map(l => String(l.date ?? '').slice(0, 7)).filter(Boolean))]
      const savedDocs = await BankStatement.find({ orgId, status: 'committed', month: { $in: months } }).select('lines').lean() as any[]
      for (const d of savedDocs) for (const l of d.lines ?? []) if (l.categoryKey) savedTagsByKey.set(rowKey(l), l.categoryKey)
    }
    const claimTags = await tagsFromClaims(orgId, parsed.lines)
    const maps = await CounterpartyMapping.find({ orgId }).lean() as any[]
    const byKey = new Map(maps.map(m => [`${m.counterpartyKey}|${m.direction}`, m]))
    const lines = (parsed.lines as any[]).map((l: any, index: number) => {
      const categoryKey = committedTagsByKey.size
        ? (committedTagsByKey.get(transactionKey(l)) ?? null)
        : (savedTagsByKey.get(rowKey(l))
          ?? (labelByKey.has(claimTags.get(index) ?? '') ? claimTags.get(index)! : null)
          ?? byKey.get(`${cpKey(l.counterparty)}|${l.direction}`)?.categoryKey ?? null)
      const categoryLabel = categoryKey ? (labelByKey.get(categoryKey) ?? null) : null
      return { index, ...l, categoryKey, categoryLabel }
    })
    res.json({ fileHash, fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance, lines,
      unrecognizedCategories: [], cached: fromStored })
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
// No "month" is taken from the client: each line is filed under the calendar month its OWN date
// falls in, not whatever the operator typed at upload — a file with stray rows outside its nominal
// period (a misfiled statement, a bank export quirk) used to silently dump those rows into whichever
// month the operator picked. One upload can therefore create/update several BankStatement docs.
router.post('/commit', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const fileHash = String(req.body?.fileHash ?? '')
  const accountLabel = String(req.body?.accountLabel ?? '').trim().slice(0, 120)
  if (!fileHash || !accountLabel) return res.status(400).json({ error: 'bad_request' })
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
    const parsedLines = cached.parsedLines as any[]

    // Group every parsed row by the calendar month its OWN date falls in. A row with no date at all
    // (rare — a parse miss) falls back to the file's overall detected month; if that's unknown too
    // there's nowhere safe to file it, so the whole commit is rejected rather than guessing.
    const monthOf = (p: any): string | null => (p.date ? String(p.date).slice(0, 7) : (cached.month ?? null))
    const undatedWithNoFallback = parsedLines.some(p => !monthOf(p))
    if (undatedWithNoFallback) return res.status(400).json({ error: 'undated_rows' })

    // Per-month opening/closing, derived from each row's own running balance rather than assuming
    // the whole file's parsed opening/closing belongs to one arbitrary month.
    const monthlyBalances = deriveMonthlyBalances(
      parsedLines.map(p => ({ date: p.date, direction: p.direction, amount: p.amount, balanceAfter: p.balanceAfter ?? null })),
      cached.openingBalance ?? null, cached.closingBalance ?? null,
    )

    const byMonth = new Map<string, any[]>()
    for (let index = 0; index < parsedLines.length; index++) {
      const p = parsedLines[index]
      const month = monthOf(p)!
      if (!byMonth.has(month)) byMonth.set(month, [])
      byMonth.get(month)!.push({ p, index })
    }

    // Existing docs for this account across every month this file touches — used to inherit a tag
    // for a row that has neither a body-provided tag nor a learned counterparty mapping, matched by
    // reference number (or content) rather than position, so a re-upload (even a non-identical file
    // covering the same transactions) doesn't silently lose tagging a human already did.
    const existingDocs = await BankStatement.find({ orgId, accountLabel: canonicalLabel, month: { $in: [...byMonth.keys()] } })
      .select('month lines openingBalance closingBalance').lean() as any[]
    const inheritedTagByKey = new Map<string, string>()
    for (const doc of existingDocs) {
      for (const l of (doc.lines ?? [])) {
        if (!l.categoryKey) continue
        inheritedTagByKey.set(transactionKey({ date: l.date ? new Date(l.date).toISOString() : null, direction: l.direction, amount: l.amount, counterparty: l.counterparty, description: l.description, referenceNo: l.referenceNo }), l.categoryKey)
      }
    }

    // When a month's opening balance can't be derived from THIS file (no explicit statement figure,
    // no running-balance column to walk), fall back to this same account's own most recently
    // committed month's closing balance before defaulting to 0 — money doesn't reset between months.
    const prevMonthOf = (m: string) => {
      const [y, mo] = m.split('-').map(Number)
      const d = new Date(Date.UTC(y, mo - 2, 1))
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
    }
    const prevMonths = [...new Set([...byMonth.keys()].map(prevMonthOf))]
    const prevDocs = await BankStatement.find({ orgId, accountLabel: canonicalLabel, month: { $in: prevMonths } })
      .select('month closingBalance').lean() as any[]
    const prevClosingByMonth = new Map(prevDocs.map(d => [d.month, d.closingBalance]))

    const results: { id: string; month: string; lineCount: number; added: number; kept: number }[] = []
    const allLinesForLearning: any[] = []
    for (const [month, entries] of byMonth) {
      const lines = entries.map(({ p, index }) => {
        // '' means "no tag chosen" on the wire (same as absent) — treat it as falsy, not as an
        // explicit empty tag, or it would always win over ?? and silently defeat inheritance below.
        const bodyKey = tagByIndex.get(index) || null
        const inheritedKey = !bodyKey ? (inheritedTagByKey.get(transactionKey({ date: p.date, direction: p.direction, amount: p.amount, counterparty: p.counterparty, description: p.description, referenceNo: p.referenceNo ?? null })) ?? null) : null
        const rawKey = bodyKey ?? inheritedKey
        const cat = rawKey ? cats.get(rawKey) : undefined
        // An unrecognized categoryKey is treated as untagged — never stored or learned.
        const categoryKey = cat ? rawKey : null
        return {
          date: p.date ? new Date(p.date) : null, description: p.description ?? '',
          counterparty: p.counterparty ?? null, direction: p.direction, amount: p.amount,
          categoryKey, categoryLabel: cat?.label ?? null, isTransfer: cat?.isTransfer ?? false, source: 'parsed',
          referenceNo: p.referenceNo ?? null, balanceAfter: p.balanceAfter ?? null,
        }
      })
      // A file ADDS to the month (Shobhit, 2026-10-26 — a whole month is too big to read in one go, so statements come
      // in weekly pieces): it replaces only the days it covers. What the month already holds before and after this
      // file's first and last day is kept, tags and all. Re-uploading a span that's already in — the whole month, or
      // the same week again — replaces those days, so nothing is double-counted.
      const ex = existingDocs.find(d => d.month === month)
      const dayOf = (d: any) => (d ? new Date(d).toISOString().slice(0, 10) : null)
      const days = lines.map(l => dayOf(l.date)).filter((d): d is string => !!d).sort()
      const lo = days[0] ?? null, hi = days[days.length - 1] ?? null
      const keptBefore = ex && lo ? (ex.lines ?? []).filter((l: any) => { const d = dayOf(l.date); return !!d && d < lo }) : []
      const keptAfter = ex && hi ? (ex.lines ?? []).filter((l: any) => { const d = dayOf(l.date); return !!d && d > hi }) : []
      const merged = [...keptBefore, ...lines, ...keptAfter]
      const totalsByCategory: any = { in: {}, out: {} }
      for (const l of merged) {
        if (!l.categoryKey) continue
        const side = totalsByCategory[l.direction]
        side[l.categoryKey] = Math.round(((side[l.categoryKey] ?? 0) + l.amount) * 100) / 100
      }
      const bal = monthlyBalances.get(month)
      const derivedOpening = bal?.opening ?? prevClosingByMonth.get(prevMonthOf(month)) ?? null
      // The month opens where its earliest piece opens and closes where its latest piece closes.
      const opening = keptBefore.length ? Number(ex.openingBalance) || 0 : Number(derivedOpening) || 0
      const closing = keptAfter.length ? Number(ex.closingBalance) || 0 : Number(bal?.closing) || 0
      const stmt = await BankStatement.findOneAndUpdate(
        { orgId, month, accountLabel: canonicalLabel },
        { $set: { openingBalance: opening, closingBalance: closing, status: 'committed',
          fileUrl: cached.fileUrl ?? null, fileHash, lines: merged, totalsByCategory, uploadedBy: res.locals.uid, isTest } },
        { upsert: true, new: true },
      )
      results.push({ id: String(stmt._id), month, lineCount: merged.length, added: lines.length, kept: keptBefore.length + keptAfter.length })
      allLinesForLearning.push(...lines)
    }

    // Learn mappings from the confirmed tags, across every month this commit touched — but never from a payment that
    // settles a claim: its tag is about that claim, and would come back on the person's next salary.
    const claimRows = await tagsFromClaims(orgId, allLinesForLearning)
    for (const [i, l] of allLinesForLearning.entries()) {
      if (!l.categoryKey || !l.counterparty || claimRows.has(i) || l.categoryKey === REIMBURSEMENT_KEY) continue
      await CounterpartyMapping.updateOne(
        { orgId, counterpartyKey: cpKey(l.counterparty), direction: l.direction },
        { $set: { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel ?? '', updatedBy: res.locals.uid } },
        { upsert: true },
      )
    }
    await BankStatementParseCache.deleteOne({ orgId, fileHash })
    results.sort((a, b) => a.month.localeCompare(b.month))
    res.json({ ok: true, statements: results })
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
    const claimRows = await tagsFromClaims(res.locals.orgId, lines)
    for (const [i, l] of lines.entries()) {
      if (!l.categoryKey || !l.counterparty || claimRows.has(i) || l.categoryKey === REIMBURSEMENT_KEY) continue
      await CounterpartyMapping.updateOne({ orgId: res.locals.orgId, counterpartyKey: cpKey(l.counterparty), direction: l.direction },
        { $set: { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel ?? '', updatedBy: res.locals.uid } }, { upsert: true })
    }
    res.json({ ok: true })
  } catch (err) { console.error('[bank-statement retag]', err); res.status(400).json({ error: 'statement_retag_failed' }) }
})

// Correct the opening/closing balance on a committed statement — for when the parser missed the
// opening balance (which breaks the cash-flow tie-out with no other fix). Explicit + logged; balances
// may be negative (overdraft). Lines/totals are untouched — only the balance fields move.
router.patch('/:id/balances', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const r2 = (n: number) => Math.round(n * 100) / 100
  const opening = Number(req.body?.openingBalance)
  const closing = Number(req.body?.closingBalance)
  if (!Number.isFinite(opening) || !Number.isFinite(closing)) return res.status(400).json({ error: 'bad_balances' })
  try {
    const stmt = await BankStatement.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId },
      { $set: { openingBalance: r2(opening), closingBalance: r2(closing), balancesEditedBy: res.locals.uid, balancesEditedAt: new Date() } },
      { new: true },
    ).select('openingBalance closingBalance').lean() as any
    if (!stmt) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true, openingBalance: stmt.openingBalance, closingBalance: stmt.closingBalance })
  } catch (err) { console.error('[bank-statement balances]', err); res.status(400).json({ error: 'statement_balances_failed' }) }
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
