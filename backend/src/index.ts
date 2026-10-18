import 'dotenv/config'
import { createApp } from './app'
import { connectDB } from './db'
import { sweepExpiredPos, closeLapsedPos } from './services/poExpiry'
import { runInventorySweepAllOrgs } from './services/inventorySweep'
import { runPayrollNudgeAllOrgs } from './services/payrollNudge'

const app = createApp()
const PORT = process.env.PORT || 4000
connectDB().then(() => {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
  const runSweep = () => {
    sweepExpiredPos().catch(e => console.error('[po sweep]', e))
    closeLapsedPos().catch(e => console.error('[po lapse]', e))
    runInventorySweepAllOrgs().catch(e => console.error('[inventory sweep]', e))
    // Nudges only — the attendance days themselves are materialized lazily on read, because this
    // interval cannot be relied on to fire (Cloud Run recycles the instance) and a payroll month
    // silently missing a day would be far worse than a missed email.
    runPayrollNudgeAllOrgs().catch(e => console.error('[payroll nudge]', e))
  }
  runSweep()
  setInterval(runSweep, 24 * 60 * 60 * 1000)
})

export default app
