import 'dotenv/config'
import { createApp } from './app'
import { connectDB } from './db'
import { sweepExpiredPos } from './services/poExpiry'
import { runInventorySweepAllOrgs } from './services/inventorySweep'

const app = createApp()
const PORT = process.env.PORT || 4000
connectDB().then(() => {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
  const runSweep = () => {
    sweepExpiredPos().catch(e => console.error('[po sweep]', e))
    runInventorySweepAllOrgs().catch(e => console.error('[inventory sweep]', e))
  }
  runSweep()
  setInterval(runSweep, 24 * 60 * 60 * 1000)
})

export default app
