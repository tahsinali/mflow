import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import { closeLapsedPos, poDatesToCheck } from './services/poExpiry'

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

test('a multi-PO run lapses on its LATEST PO expiry, not the first one', async () => {
  await connectDB()
  const ORG2 = 'po-lapse-run'
  const member = (n: string, exp: string) => ({ poNumber: n, clientGstin: 'G', parsedExpiryDate: new Date(`${exp}T07:30:00Z`), lines: [{ clientSku: 'S', qty: 10 }] })
  // Run expiry = first PO's (7 Oct); the client later extended the third PO to 19 Oct.
  await PoDraft.create({
    orgId: ORG2, clientName: 'C', clientGstin: 'G', status: 'review', createdBy: 's', poNumber: 'A + B + C',
    createdAt: new Date('2026-10-01T06:00:00Z'), dispatchTargetDate: new Date('2026-10-06T07:30:00Z'), poExpiryDate: new Date('2026-10-07T07:30:00Z'),
    sourcePos: [member('A', '2026-10-07'), member('B', '2026-10-16'), member('C', '2026-10-19')], lines: [{ clientSku: 'S', qty: 30 }],
  })
  expect((await closeLapsedPos(ORG2, NOW)).closed).toEqual([])                                  // 19 + 2 = 21 > 18 → open
  expect((await closeLapsedPos(ORG2, new Date('2026-10-22T06:00:00Z'))).closed.map(c => c.poNumber).sort()).toEqual(['A', 'B', 'C'])
})

test('the suspect-expiry list judges a run by its latest PO expiry too', async () => {
  await connectDB()
  const ORG3 = 'po-lapse-suspect'
  await PoDraft.create({
    orgId: ORG3, clientName: 'C', clientGstin: 'G', status: 'review', createdBy: 's', poNumber: 'A + B',
    createdAt: new Date('2026-10-01T06:00:00Z'), poExpiryDate: new Date('2026-10-07T07:30:00Z'),
    sourcePos: [{ poNumber: 'A', clientGstin: 'G', parsedExpiryDate: new Date('2026-10-07T07:30:00Z') }, { poNumber: 'B', clientGstin: 'G', parsedExpiryDate: new Date('2027-01-07T07:30:00Z') }],
  })
  expect((await poDatesToCheck(ORG3)).map(x => x.expiry)).toEqual(['2027-01-07'])
})
