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
}
export interface CashFlowInputs { lines: ResolvedCashLine[]; balanceDelta: number } // transfers already excluded upstream
export interface CashSubtotalLine { key: string; label: string; amount: number }
export interface CashSection { inflows: CashSubtotalLine[]; outflows: CashSubtotalLine[]; totalIn: number; totalOut: number; net: number }
export interface CashFlowFlag { categoryLabel: string; direction: 'in' | 'out'; amount: number; reason: 'untagged' }
export interface CashFlowStatement {
  operating: CashSection; investing: CashSection; financing: CashSection
  ocf: number; capex: number; fcf: number
  netChange: number; balanceDelta: number; discrepancy: number
  flags: CashFlowFlag[]
  // populated by the DB wrapper, not the pure function:
  month?: string; accountsIncluded?: string[]; accountsMissing?: string[]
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
    .map(l => ({ categoryLabel: l.categoryLabel || '(untagged)', direction: l.direction, amount: r2(l.amount), reason: 'untagged' as const }))
  return { operating, investing, financing, ocf, capex, fcf, netChange, balanceDelta, discrepancy: r2(netChange - balanceDelta), flags }
}
