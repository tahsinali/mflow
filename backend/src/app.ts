import express from 'express'
import cors from 'cors'
import usersRouter from './routes/users'
import authRouter from './routes/auth'
import jobsRouter from './routes/jobs'
import tasksRouter from './routes/tasks'
import productConfigRouter from './routes/productConfig'
import adminRouter from './routes/admin'
import subLotsRouter from './routes/sublots'
import millRunsRouter from './routes/millRuns'
import packTallyRouter from './routes/packTally'
import challansRouter from './routes/challans'
import grnRouter from './routes/grn'
import stockRouter from './routes/stock'
import flagsRouter from './routes/flags'
import skuCatalogRouter from './routes/skuCatalog'
import poRouter from './routes/po'
import demandRouter from './routes/demand'
import materialsRouter from './routes/materials'
import rawMaterialsRouter from './routes/rawMaterials'
import orgRouter from './routes/org'
import traceRouter from './routes/trace'
import watchtowerRouter from './routes/watchtower'
import vendorInvoicesRouter from './routes/vendorInvoices'
import inventoryRouter from './routes/inventory'
import finishedGoodsRouter from './routes/finishedGoods'
import packingInvoicesRouter from './routes/packingInvoices'
import intermediateMaterialsRouter from './routes/intermediateMaterials'
import whiteLabelPoRouter from './routes/whiteLabelPo'
import qualityRouter from './routes/quality'
import labTestsRouter from './routes/labTests'
import labOrdersRouter from './routes/labOrders'
import cartonConfigRouter from './routes/cartonConfig'
import clientBatchFormatRouter from './routes/clientBatchFormat'
import clientTermsRouter from './routes/clientTerms'
import priceDiscrepanciesRouter from './routes/priceDiscrepancies'
import accountsRouter from './routes/accounts'
import reimbursementsRouter from './routes/reimbursements'
import expensesRouter from './routes/expenses'
import dailyReviewRouter from './routes/dailyReview'
import workHistoryRouter from './routes/workHistory'
import productivityTrendRouter from './routes/productivityTrend'
import purchasingRouter from './routes/purchasing'
import materialsAnalyticsRouter from './routes/materialsAnalytics'
import consumablesRouter from './routes/consumables'
import complianceRouter from './routes/compliance'
import incidentsRouter from './routes/incidents'
import notificationsRouter from './routes/notifications'
import remindersRouter from './routes/reminders'
import bankStatementsRouter from './routes/bank-statements'
import channelSalesRouter from './routes/channelSales'
import blinkitPulseRouter from './routes/blinkitPulse'
import todosRouter from './routes/todos'
import webhooksRouter from './routes/webhooks'
import workerWagesRouter from './routes/workerWages'
import attendanceRouter from './routes/attendance'
import payrollRouter from './routes/payroll'
import holidaysRouter from './routes/holidays'
import leaveRouter from './routes/leave'
import reportsRouter from './routes/reports'
import planRouter from './routes/plan'
import plannerRouter from './routes/planner'
import plannerSetupRouter from './routes/plannerSetup'
import productionRouter from './routes/production'
import productLaunchesRouter from './routes/productLaunches'
import billingRouter from './routes/billing'
import creditNotesRouter from './routes/creditNotes'
import paymentsRouter from './routes/payments'

// Build the Express app WITHOUT side effects (no DB connect, no listen, no timers).
// `index.ts` wires those for prod; tests import this directly via supertest (L2 route-contract).
export function createApp() {
  const app = express()
  const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:5173').split(',')
  // In dev, accept any localhost / 127.0.0.1 origin — Vite hops ports (5173→5174…) when one
  // is taken, and a hard-coded single origin then silently breaks every API call via CORS.
  // Production stays strict (set NODE_ENV=production + an explicit CORS_ORIGINS allowlist).
  const isDevLocalOrigin = (o: string) => /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o)
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || (process.env.NODE_ENV !== 'production' && isDevLocalOrigin(origin))) {
        callback(null, true)
      } else {
        callback(new Error('Not allowed by CORS'))
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type'],
  }))
  // Provider webhooks are mounted BEFORE express.json() — they parse their own raw body so the
  // signature can be verified over the exact bytes received (json() would consume the stream first).
  app.use('/api/webhooks', webhooksRouter)

  app.use(express.json({ limit: '20mb' })) // base64 PO PDFs can be ~1–2 MB

  app.get('/health', (_, res) => res.json({ ok: true }))
  app.use('/api/auth', authRouter) // PUBLIC (no requireAuth) — floor login-code + PIN sign-in
  app.use('/api/users', usersRouter)
  app.use('/api/jobs', jobsRouter)
  app.use('/api/tasks', tasksRouter)
  app.use('/api/product-config', productConfigRouter)
  app.use('/api/admin', adminRouter)
  app.use('/api/stock', stockRouter)
  app.use('/api/flags', flagsRouter)
  app.use('/api/sku-catalog', skuCatalogRouter)
  app.use('/api/po', poRouter)
  app.use('/api/demand', demandRouter)
  app.use('/api/sublots', subLotsRouter)
  app.use('/api/mill-runs', millRunsRouter)
  app.use('/api/pack-tally', packTallyRouter)
  app.use('/api/challans', challansRouter)
  app.use('/api/grn', grnRouter)
  app.use('/api/materials', materialsRouter)
  app.use('/api/raw-materials', rawMaterialsRouter)
  app.use('/api/org', orgRouter)
  app.use('/api/trace', traceRouter)
  app.use('/api/watchtower', watchtowerRouter)
  app.use('/api/vendor-invoices', vendorInvoicesRouter)
  app.use('/api/inventory', inventoryRouter)
  app.use('/api/finished-goods', finishedGoodsRouter)
  app.use('/api/packing-invoices', packingInvoicesRouter)
  app.use('/api/intermediate-materials', intermediateMaterialsRouter)
  app.use('/api/white-label', whiteLabelPoRouter)
  app.use('/api/quality', qualityRouter)
  app.use('/api/lab-tests', labTestsRouter)
  app.use('/api/lab-orders', labOrdersRouter)
  app.use('/api/carton-config', cartonConfigRouter)
  app.use('/api/client-batch-format', clientBatchFormatRouter)
  app.use('/api/client-terms', clientTermsRouter)
  app.use('/api/price-discrepancies', priceDiscrepanciesRouter)
  app.use('/api/accounts', accountsRouter)
  app.use('/api/reimbursements', reimbursementsRouter)
  app.use('/api/expenses', expensesRouter)
  app.use('/api/daily-review', dailyReviewRouter)
  app.use('/api/work-history', workHistoryRouter)
  app.use('/api/productivity-trend', productivityTrendRouter)
  app.use('/api/purchasing', purchasingRouter)
  app.use('/api/materials-analytics', materialsAnalyticsRouter)
  app.use('/api/consumables', consumablesRouter)
  app.use('/api/compliance', complianceRouter)
  app.use('/api/incidents', incidentsRouter)
  app.use('/api/notifications', notificationsRouter)
  app.use('/api/reminders', remindersRouter)
  app.use('/api/bank-statements', bankStatementsRouter)
  app.use('/api/channel-sales', channelSalesRouter)
  app.use('/api/blinkit-pulse', blinkitPulseRouter)
  app.use('/api/billing', billingRouter)
  app.use('/api/credit-notes', creditNotesRouter)
  app.use('/api/payments', paymentsRouter)
  app.use('/api/todos', todosRouter)
  app.use('/api/attendance', attendanceRouter)
  app.use('/api/payroll', payrollRouter)
  app.use('/api/hr/holidays', holidaysRouter)
  app.use('/api/hr/leave', leaveRouter)
  app.use('/api/reports', reportsRouter)
  app.use('/api/reports/wages', workerWagesRouter)
  app.use('/api/plan', planRouter)
  app.use('/api/planner', plannerRouter)
  app.use('/api/planner', plannerSetupRouter)
  app.use('/api/production', productionRouter)
  app.use('/api/launches', productLaunchesRouter)

  return app
}
