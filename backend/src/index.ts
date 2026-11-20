import 'dotenv/config'
import { promoteBufferedPosAllOrgs } from './services/inboundPoPromote'
import { createApp } from './app'
import { connectDB } from './db'
import { sweepExpiredPos } from './services/poExpiry'
import { runInventorySweepAllOrgs } from './services/inventorySweep'
import { runPayrollNudgeAllOrgs } from './services/payrollNudge'
import { sweepOldGrnFiles } from './services/grnFileStore'

const app = createApp()
const PORT = process.env.PORT || 4000
connectDB().then(() => {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
  const runSweep = () => {
    sweepExpiredPos().catch(e => console.error('[po sweep]', e))
    // Safety net for an emailed PO the intake created but could not settle (it settles at once now; the 15-min cron is off).
    promoteBufferedPosAllOrgs().catch(e => console.error('[po promote]', e))
    runInventorySweepAllOrgs().catch(e => console.error('[inventory sweep]', e))
    // Nudges only — the attendance days themselves are materialized lazily on read, because this
    // interval cannot be relied on to fire (Cloud Run recycles the instance) and a payroll month
    // silently missing a day would be far worse than a missed email.
    runPayrollNudgeAllOrgs().catch(e => console.error('[payroll nudge]', e))
    // GRN source files are kept 30 days. Idempotent, so firing on every instance start as well is fine.
    sweepOldGrnFiles().catch(e => console.error('[grn file sweep]', e))
  }
  runSweep()
  setInterval(runSweep, 24 * 60 * 60 * 1000)
})

export default app
