// Cash Flow Statement engine (Financial Reports P2). Direct method, bank-authoritative:
// classify each committed bank line by its category's `activity` (Operating/Investing/Financing),
// produce the three-section waterfall, OCF/FCF, and tie the net change out to actual bank-balance
// movement. US-GAAP classification lives in the seed/category tags, not here — this function is a
// pure, policy-agnostic aggregator over already-resolved lines. Mirrors the services/mis.ts split:
// pure `computeCashFlow` (unit-testable) + async `computeCashFlowStatement` DB wrapper.

export type Activity = 'operating' | 'investing' | 'financing'
export interface ResolvedCashLine {
  categoryKey: string | null; categoryLabel: string
  activity: Activity; direction: 'in' | 'out'; amount: number
  tagged: boolean   // false = categoryKey null or category had no activity → defaulted to operating
  description?: string; counterparty?: string   // bank narration — carried so untagged flags are legible
}
export interface CashFlowInputs { lines: ResolvedCashLine[]; balanceDelta: number } // transfers already excluded upstream
export interface CashSubtotalLine { key: string; label: string; amount: number }
export interface CashSection { inflows: CashSubtotalLine[]; outflows: CashSubtotalLine[]; totalIn: number; totalOut: number; net: number }
export interface CashFlowFlag { categoryLabel: string; direction: 'in' | 'out'; amount: number; reason: 'untagged'; description?: string; counterparty?: string }
export interface CashFlowStatement {
  operating: CashSection; investing: CashSection; financing: CashSection
  ocf: number; capex: number; fcf: number
  netChange: number; balanceDelta: number; discrepancy: number
  flags: CashFlowFlag[]
  // populated by the DB wrapper, not the pure function:
  month?: string; accountsIncluded?: string[]; accountsMissing?: string[]
  // set only by redactIncome() below — tells the frontend this is the analyst income-redacted view.
  redacted?: boolean
}

const r2 = (n: number) => Math.round(n * 100) / 100

function buildSection(lines: ResolvedCashLine[]): CashSection {
  const agg = (dir: 'in' | 'out') => {
    const by = new Map<string, CashSubtotalLine>()
    for (const l of lines) {
      if (l.direction !== dir) continue
      const key = l.categoryKey ?? '__untagged__'
      const cur = by.get(key) ?? { key, label: l.categoryLabel || key, amount: 0 }
      cur.amount = r2(cur.amount + l.amount)
      by.set(key, cur)
    }
    return [...by.values()]
  }
  const inflows = agg('in'), outflows = agg('out')
  const totalIn = r2(inflows.reduce((s, x) => s + x.amount, 0))
  const totalOut = r2(outflows.reduce((s, x) => s + x.amount, 0))
  return { inflows, outflows, totalIn, totalOut, net: r2(totalIn - totalOut) }
}

export function computeCashFlow(inp: CashFlowInputs): CashFlowStatement {
  const of = (a: Activity) => inp.lines.filter(l => l.activity === a)
  const operating = buildSection(of('operating'))
  const investing = buildSection(of('investing'))
  const financing = buildSection(of('financing'))
  const ocf = operating.net
  const capex = investing.totalOut
  const fcf = r2(ocf - capex)
  const netChange = r2(operating.net + investing.net + financing.net)
  const balanceDelta = r2(inp.balanceDelta)
  const flags: CashFlowFlag[] = inp.lines.filter(l => !l.tagged)
    .map(l => ({ categoryLabel: l.categoryLabel || '(untagged)', direction: l.direction, amount: r2(l.amount), reason: 'untagged' as const, description: l.description, counterparty: l.counterparty }))
  return { operating, investing, financing, ocf, capex, fcf, netChange, balanceDelta, discrepancy: r2(netChange - balanceDelta), flags }
}

// analyst view (2026-08-19, Tahsin's income/expense split): outflows are an expense, keep them —
// inflows are income, strip them. `net` per section is recomputed with inflow=0 (so it reads as
// "just the outflow total, negated" rather than a fabricated number); the top-level combined
// metrics (ocf/fcf/netChange/balanceDelta/discrepancy) all mix inflow and outflow by definition, so
// there's no honest partial value to show — they're zeroed and the frontend hides them entirely
// behind `redacted`, not just when they happen to be 0. `capex` is untouched: investing.totalOut is
// a pure outflow already. Flags for 'in'-direction untagged lines are dropped (they carry an amount).
export function redactIncome(stmt: CashFlowStatement): CashFlowStatement {
  const stripSection = (s: CashSection): CashSection => ({
    inflows: [], outflows: s.outflows, totalIn: 0, totalOut: s.totalOut, net: -s.totalOut,
  })
  return {
    ...stmt,
    operating: stripSection(stmt.operating),
    investing: stripSection(stmt.investing),
    financing: stripSection(stmt.financing),
    ocf: 0, fcf: 0, netChange: 0, balanceDelta: 0, discrepancy: 0,
    flags: stmt.flags.filter(f => f.direction === 'out'),
    redacted: true,
  }
}

// ── DB wrapper ───────────────────────────────────────────────────────────────
// Fetch the month's committed BankStatements for the org, resolve each line's `activity` by joining
// its categoryKey back to the org category defs (out→expenseCategories, in→incomeCategories), exclude
// transfers, default untagged→operating (flagged), and tie out to Σ(closing−opening). No accrual data.
import BankStatement from '../models/BankStatement'
import Organization from '../models/Organization'

export async function computeCashFlowStatement(orgId: string, month: string): Promise<CashFlowStatement> {
  const org = await Organization.findOne({ slug: orgId })
    .select('settings.expenseCategories settings.incomeCategories settings.bankAccounts').lean() as any
  const s = org?.settings ?? {}
  const expAct = new Map<string, Activity>((s.expenseCategories || []).map((c: any) => [c.key, (c.activity || 'operating') as Activity]))
  const incAct = new Map<string, Activity>((s.incomeCategories || []).map((c: any) => [c.key, (c.activity || 'operating') as Activity]))

  const stmts = await BankStatement.find({ orgId, month, status: 'committed' })
    .select('accountLabel openingBalance closingBalance lines').lean() as any[]

  const lines: ResolvedCashLine[] = []
  let balanceDelta = 0
  for (const st of stmts) {
    balanceDelta += (Number(st.closingBalance) || 0) - (Number(st.openingBalance) || 0)
    for (const l of st.lines || []) {
      if (l.isTransfer) continue
      const dir = l.direction as 'in' | 'out'
      const map = dir === 'out' ? expAct : incAct
      const found = l.categoryKey ? map.get(l.categoryKey) : undefined
      lines.push({
        categoryKey: l.categoryKey ?? null,
        categoryLabel: l.categoryLabel || l.categoryKey || '(untagged)',
        activity: found ?? 'operating',
        direction: dir,
        amount: Number(l.amount) || 0,
        tagged: !!found,
        description: l.description || undefined,
        counterparty: l.counterparty || undefined,
      })
    }
  }

  const report = computeCashFlow({ lines, balanceDelta })
  const included = stmts.map(st => st.accountLabel)
  const activeAccts = (s.bankAccounts || []).filter((a: any) => a.active).map((a: any) => a.label)
  report.month = month
  report.accountsIncluded = included
  report.accountsMissing = activeAccts.filter((a: string) => !included.includes(a))
  return report
}
