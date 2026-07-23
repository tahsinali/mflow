import { Router } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { pdfHash } from '../services/poDedup'
import { parseBankStatement } from '../services/bankStatementParse'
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
    const parsed = await parseBankStatement(dataBase64, mediaType)
    await BankStatementParseCache.updateOne({ orgId, fileHash }, { $set: {
      fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance,
      parsedLines: parsed.lines, createdAt: new Date(),
    } }, { upsert: true })
    // Pre-apply remembered mappings by (counterparty, direction).
    const maps = await CounterpartyMapping.find({ orgId }).lean() as any[]
    const byKey = new Map(maps.map(m => [`${m.counterpartyKey}|${m.direction}`, m]))
    const lines = parsed.lines.map((l, index) => {
      const m = byKey.get(`${cpKey(l.counterparty)}|${l.direction}`)
      return { index, ...l, categoryKey: m?.categoryKey ?? null, categoryLabel: m?.categoryLabel ?? l.suggestedCategory ?? null }
    })
    res.json({ fileHash, fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance, lines })
  } catch (err) {
    console.error('[bank-statement resolve]', err)
    res.status(400).json({ error: 'statement_parse_failed' })
  }
})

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
      const categoryKey = tagByIndex.get(index) ?? null
      const cat = categoryKey ? cats.get(categoryKey) : undefined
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
      { orgId, month, accountLabel },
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

export default router
