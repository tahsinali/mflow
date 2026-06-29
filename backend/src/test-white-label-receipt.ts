import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import { recordWhiteLabelReceipt } from './services/finishedGoods'

const ORG = 'org-wl-receipt'
beforeAll(async () => { await connectDB() })

it('mints a white-label lot + a received ledger row', async () => {
  const lot = await recordWhiteLabelReceipt(ORG, { clientSku: 'MK-200', productLabel: 'Makhana 200g', qty: 1000, batchCode: 'VEND-MK-1', supplierBatchRef: 'SBR-9' }, 'u')
  expect(lot.get('source')).toBe('white_label')
  const rows = await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot._id }).lean()
  expect(rows).toHaveLength(1)
  expect(rows[0].reason).toBe('received')
  expect(rows[0].delta).toBe(1000)
})
