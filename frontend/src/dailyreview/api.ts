import { apiGet } from '../api/client'

export interface DailyReviewPayload {
  date: string
  production: { throughput24h: unknown[]; orders: unknown[]; allOpenByProduct: unknown[] }
  outcome7d: { onTimeRate: number | null; lagged: unknown[] }
  risks: { stockouts: unknown[] }
  value?: { currency: string }
}

export function fetchDailyReview(): Promise<DailyReviewPayload> {
  return apiGet<DailyReviewPayload>('/daily-review')
}
