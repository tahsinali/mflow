import { useEffect, useState } from 'react'
import { fetchDailyReview, type DailyReviewPayload } from './api'

export default function DailyReviewPage() {
  const [data, setData] = useState<DailyReviewPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    fetchDailyReview().then(d => { if (live) setData(d) }).catch(e => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [])
  return (
    <div className="p-4 md:p-6 space-y-4">
      <h1 className="text-xl font-semibold">Daily Review</h1>
      {error && <p className="text-red-600 text-sm">{error}</p>}
      <pre className="text-xs bg-gray-50 p-3 rounded overflow-auto">{JSON.stringify(data, null, 2)}</pre>
    </div>
  )
}
