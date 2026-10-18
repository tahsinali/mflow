import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import { closeLapsedPos } from './services/poExpiry'

const ORG = 'po-lapse'
const NOW = new Date('2026-10-18T06:00:00Z')   // 18 Oct IST
const po = (n: string, received: string, target: string | null, expiry: string | null, extra: Record<string, unknown> = {}) => PoDraft.create({
  orgId: ORG, clientName: 'C', clientGstin: 'G', status: 'review', createdBy: 's', poNumber: n, createdAt: new Date(`${received}T06:00:00Z`),
  ...(target ? { dispatchTargetDate: new Date(`${target}T07:30:00Z`) } : {}), ...(expiry ? { poExpiryDate: new Date(`${expiry}T07:30:00Z`) } : {}),
  lines: [{ clientSku: 'S', qty: 10 }], ...extra,
})

test('a PO closes 2 days after its expiry; no expiry = 7 days after target; a suspect expiry is left for a person', async () => {
  await connectDB()
  await po('EXP-15', '2026-10-10', '2026-10-14', '2026-10-15')   // 15 + 2 = 17 < 18 → closes
  await po('EXP-16', '2026-10-11', '2026-10-15', '2026-10-16')   // 16 + 2 = 18, not past → stays
  await po('NOEXP', '2026-10-01', '2026-10-10', null)            // 10 + 7 = 17 < 18 → closes
  await po('BAD', '2026-10-01', '2026-10-05', '2026-09-01')      // expiry before it arrived → suspect
  const job = await ProductionJob.create({ orgId: ORG, productName: 'X', poNumber: 'EXP-15', status: 'completed', targetUnits: 10, createdBy: 's' } as any).catch(() => null)
  if (job) await PoDraft.updateOne({ orgId: ORG, poNumber: 'EXP-15' }, { $set: { createdJobIds: [job._id] } })

  const r = await closeLapsedPos(ORG, NOW)
  expect(r.closed.map(c => c.poNumber).sort()).toEqual(['EXP-15', 'NOEXP'])
  expect(r.suspect).toHaveLength(1)
  expect(await PoCloseout.findOne({ orgId: ORG, poNumber: 'EXP-15' }).lean()).toMatchObject({ closeNote: 'Closed automatically: PO expired 2026-10-15' })
  const status = async (n: string) => ((await PoDraft.findOne({ orgId: ORG, poNumber: n }).lean()) as any).status
  expect(await status('EXP-15')).toBe('completed')      // a run in review completes too, once all its POs are closed
  expect(await status('EXP-16')).toBe('review')
  expect(await status('BAD')).toBe('review')
  if (job) expect(((await ProductionJob.findById(job._id).lean()) as any).status).toBe('completed')   // made, not dispatched: kept
  // Run again: nothing more to do.
  expect((await closeLapsedPos(ORG, NOW)).closed).toEqual([])
})
