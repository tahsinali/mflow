import { useEffect, useState } from 'react'
import { fetchDailyReview, type DailyReviewPayload } from './api'
import { useTheme } from './useTheme'
import { ProductionProgress } from './sections/ProductionProgress'
import { DeliveryOutcome } from './sections/DeliveryOutcome'
import { RisksStockouts } from './sections/RisksStockouts'
import { CashSummary } from './sections/CashSummary'
import { ComplianceSummary } from './sections/ComplianceSummary'

export default function DailyReviewPage() {
  const [data, setData] = useState<DailyReviewPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { theme, toggle } = useTheme()
  useEffect(() => {
    let live = true
    fetchDailyReview().then((d) => live && setData(d)).catch((e) => live && setError(String(e)))
    return () => { live = false }
  }, [])
  return (
    <div className="dr-root p-4 md:p-6" data-dr-theme={theme}>
      <header className="flex items-center justify-between rounded-xl px-5 py-3 text-white" style={{ background: 'var(--dr-accent)' }}>
        <div><h1 className="text-lg font-semibold">Daily Review</h1><div className="text-xs opacity-80">{data ? new Date(data.date).toDateString() : ''}</div></div>
        <button onClick={toggle} className="rounded-full px-3 py-1 text-sm" style={{ background: 'rgba(255,255,255,.18)' }}>{theme === 'light' ? '🌙 Dark' : '☀ Light'}</button>
      </header>
      {error && <p className="mt-4 text-sm" style={{ color: 'var(--dr-red)' }}>{error}</p>}
      {!data && !error && <p className="mt-4 text-sm" style={{ color: 'var(--dr-muted)' }}>Loading…</p>}
      {data && (
        <div className="mt-6 space-y-6">
          {data.cash && <CashSummary cash={data.cash} />}
          <ProductionProgress production={data.production} />
          <DeliveryOutcome outcome={data.outcome7d} />
          <RisksStockouts risks={data.risks} intermediateStock={data.intermediateStock ?? []} />
          <ComplianceSummary compliance={data.compliance} />
        </div>
      )}
    </div>
  )
}
