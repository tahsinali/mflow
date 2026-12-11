import { beforeEach, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

// quality_manager's screens (2026-12-11): off HR-Ops, onto planning, sales, dashboards and inventory.
// Every GET below is what one of those screens loads first; a 403 here is a page that opens blank.

let orgId = ''
const qm = () => as({ uid: 'qm', roles: ['quality_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

it('quality manager opens planning, sales, dashboards and inventory', async () => {
  for (const path of [
    '/api/plan/demand', '/api/plan/history', '/api/production/runs',
    '/api/challans/grn-overview', '/api/challans/open-pos', '/api/po/list', '/api/po/clients', '/api/po/expired', '/api/po', '/api/launches',
    '/api/daily-review', '/api/demand/dashboard', '/api/materials-analytics',
    '/api/purchasing/pending', '/api/purchasing/pos', '/api/consumables', '/api/stock',
    '/api/finished-goods', '/api/sku-catalog', '/api/materials', '/api/materials/vendors', '/api/raw-materials/po', '/api/intermediate-materials/po',
  ]) expect((await qm().get(path)).status, path).not.toBe(403)
})

it('quality manager is off HR-Ops and still off ₹ and setup', async () => {
  for (const path of ['/api/attendance/queue', '/api/payroll/2026-06/grid', '/api/payroll/2026-06', '/api/finished-goods/value-report'])
    expectDenied(await qm().get(path))
})
