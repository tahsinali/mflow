import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { as } from './test/http'
import { dispatchOrders } from './services/plannerDispatch'
import { closePos } from './services/openPoBook'
import PlannerProduct from './models/PlannerProduct'
import PlannerFamily from './models/PlannerFamily'

const NOW = new Date('2026-10-16T06:00:00Z')   // Fri 16 Oct; window starts Wed 14
const GSTIN = '29ABCDE1234F1Z5'

test('dispatch orders: every order due in the window, including one already shipped in full', async () => {
  await connectDB()
  const ORG = 'planner-dispatch'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const po = (n: string, due: string, qty: number) => PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date(`${due}T07:30:00Z`), lines: [{ clientSku: 'A', qty, packSizeGrams: 500 }] })
  await po('FULL', '2026-10-19', 100)    // shipped in full before its date: the grid's open orders drop this
  await po('PART', '2026-10-20', 200)
  await po('OUTSIDE', '2026-10-28', 999)   // after the window
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'completed', createdBy: 's', poNumber: 'DONE', dispatchTargetDate: new Date('2026-10-18T07:30:00Z'), lines: [{ clientSku: 'A', qty: 70, packSizeGrams: 500 }] })
  const ship = (n: string, units: number) => Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: [n], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: units }] } as any)
  await ship('FULL', 100)
  await ship('PART', 50)

  const rows = await dispatchOrders(ORG, '2026-10-14', NOW)
  expect(rows.map(r => r.ourSku)).toEqual(['MS-A'])
  const orders = [...rows[0].orders].sort((a, b) => a.target.localeCompare(b.target))
  // A closed PO counts only what shipped: DONE (completed, nothing shipped) is gone; FULL shipped in full stays.
  expect(orders.map(o => [o.target, o.ordered, o.shipped, o.owed])).toEqual([['2026-10-19', 100, 100, 0], ['2026-10-20', 200, 50, 150]])
  expect(orders[0].poNumbers).toEqual(['FULL'])
  expect(orders[0].channelKey).toBe('FirstClub — Bangalore')   // channel group × city (Tahsin 2026-11-19)
  expect(orders[0].channel).toBe('FirstClub')
})

test('dispatch orders: dates never stop an order counting; only shipping or a person closing the PO does', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-late'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const late = (n: string, qty: number, expiry?: string) => PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date('2026-10-14T07:30:00Z'), ...(expiry ? { poExpiryDate: new Date(`${expiry}T07:30:00Z`) } : {}), lines: [{ clientSku: 'A', qty, packSizeGrams: 500 }] })
  await late('NOEXP', 100)                  // past its ship date, no expiry
  await late('EXPIRED', 200, '2026-10-15')  // past its expiry
  const owed = async () => (await dispatchOrders(ORG, '2026-10-14', NOW))[0].orders.map(o => o.owed).sort((a, b) => a - b)
  expect(await owed()).toEqual([100, 200])
  // Closed with nothing shipped: it leaves the Dispatch tab altogether (Tahsin 2026-11-18).
  await closePos(ORG, 'u1', [{ poNumber: 'EXPIRED', clientGstin: GSTIN }], 'Will not fulfill')
  expect(await owed()).toEqual([100])
})

test('dispatch orders route: editors only, needs a start', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-route'
  expect((await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).get('/api/planner/dispatch-orders?start=2026-10-14')).status).toBe(403)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/dispatch-orders')).status).toBe(400)
  expect((await as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' }).get('/api/planner/dispatch-orders?start=2026-10-14')).status).toBe(200)
})

test('dispatch orders: each product carries its family and name from setup, and days widens the window', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-family'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const fam = await PlannerFamily.create({ orgId: ORG, name: 'Pancakes' })
  await PlannerProduct.create({ orgId: ORG, ourSku: 'MS-A', displayName: 'Blueberry Pancake', familyId: String(fam._id) })
  const po = (n: string, due: string) => PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date(`${due}T07:30:00Z`), lines: [{ clientSku: 'A', qty: 50, packSizeGrams: 500 }] })
  await po('IN', '2026-10-19')
  await po('LATER', '2026-10-27')   // day 14 from the 14th: only in a 15-day window
  // Shipped in full but still open — the case that lost its family when the family came from the grid.
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['IN'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 50 }] } as any)

  const week = await dispatchOrders(ORG, '2026-10-14', NOW)
  expect([week[0].familyId, week[0].name]).toEqual([String(fam._id), 'Blueberry Pancake'])
  expect(week[0].orders.map(o => o.poNumbers[0])).toEqual(['IN'])
  const wide = await dispatchOrders(ORG, '2026-10-14', NOW, 15)
  expect(wide[0].orders.map(o => o.poNumbers[0]).sort()).toEqual(['IN', 'LATER'])

  const pm = as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' })
  expect((await pm.get('/api/planner/dispatch-orders?start=2026-10-14&days=15')).status).toBe(200)
  expect((await pm.get('/api/planner/dispatch-orders?start=2026-10-14&days=99')).status).toBe(400)
  expect((await pm.get('/api/planner?start=2026-10-14&days=0')).status).toBe(400)
})

test('dispatch orders with outside: open orders still owed before or after the window come too, flagged', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-outside'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const po = (n: string, due: string, qty: number, status: 'review' | 'completed' = 'review') => PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status, createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date(`${due}T07:30:00Z`), lines: [{ clientSku: 'A', qty, packSizeGrams: 500 }] })
  await po('OLD', '2026-09-30', 80)            // weeks before the window, part shipped: 50 still owed
  await po('OLDDONE', '2026-09-29', 60)        // before the window, shipped in full but still open: counts (owes 0)
  await po('OLDCLOSED', '2026-09-28', 90, 'completed')   // completed: not open, left out
  await po('IN', '2026-10-16', 40)
  await po('LATE', '2026-11-30', 200)          // after the window
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['OLD'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-01T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 30 }] } as any)
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['OLDDONE'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-01T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 60 }] } as any)

  const plain = await dispatchOrders(ORG, '2026-10-14', NOW)
  expect(plain[0].orders.map(o => o.poNumbers[0])).toEqual(['IN'])
  const all = (await dispatchOrders(ORG, '2026-10-14', NOW, 7, true))[0].orders
  const by = (n: string) => all.find(o => o.poNumbers[0] === n)
  expect(all.map(o => o.poNumbers[0]).sort()).toEqual(['IN', 'LATE', 'OLD', 'OLDDONE'])
  expect([by('OLDDONE')!.outside, by('OLDDONE')!.ordered, by('OLDDONE')!.shipped, by('OLDDONE')!.owed]).toEqual([true, 60, 60, 0])
  expect([by('OLD')!.outside, by('OLD')!.ordered, by('OLD')!.shipped, by('OLD')!.owed]).toEqual([true, 80, 30, 50])
  expect([by('LATE')!.outside, by('LATE')!.owed]).toEqual([true, 200])
  expect(by('IN')!.outside).toBeUndefined()
})

test('dispatch orders: a PO closed after part shipped counts only what shipped', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-closed-part'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Cloudkart', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'PART',
    dispatchTargetDate: new Date('2026-10-16T07:30:00Z'), lines: [{ clientSku: 'A', qty: 1000, packSizeGrams: 500 }] })
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PART'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 300 }] } as any)
  await closePos(ORG, 'u1', [{ poNumber: 'PART', clientGstin: GSTIN }], 'Will not fulfill')
  const o = (await dispatchOrders(ORG, '2026-10-14', NOW, 7, true))[0].orders
  expect(o.map(x => [x.ordered, x.shipped, x.owed])).toEqual([[300, 300, 0]])
})

test('dispatch orders (outside): each order says whether its PO is open; the product carries its whole plan from today on', async () => {
  const PlanCell = (await import('./models/PlanCell')).default
  await connectDB()
  const ORG = 'planner-dispatch-open-ahead'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const po = (n: string, due: string, status: 'review' | 'completed' = 'review') => PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status, createdBy: 's', poNumber: n,
    dispatchTargetDate: new Date(`${due}T07:30:00Z`), lines: [{ clientSku: 'A', qty: 100, packSizeGrams: 500 }] })
  await po('OPEN', '2026-10-17')
  await po('DONE', '2026-10-15', 'completed')
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['DONE'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-14T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 100 }] } as any)
  // Today (16 Oct): 50 planned, 20 already went; 30 on the 18th; 999 well after the window; 70 yesterday (past, not ahead).
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['OPEN'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-16T05:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 20 }] } as any)
  for (const [date, plannedUnits] of [['2026-10-15', 70], ['2026-10-16', 50], ['2026-10-18', 30], ['2026-12-30', 999]] as const)
    await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date, plannedUnits, updatedBy: 'u' })
  const [row] = await dispatchOrders(ORG, '2026-10-14', NOW, 7, true)
  expect(Object.fromEntries(row.orders.map(o => [o.poNumbers[0], o.open]))).toEqual({ OPEN: true, DONE: false })
  expect(row.ahead).toEqual([{ date: '2026-10-16', units: 30 }, { date: '2026-10-18', units: 30 }, { date: '2026-12-30', units: 999 }])
  expect((await dispatchOrders(ORG, '2026-10-14', NOW, 7, false))[0].ahead).toBeUndefined()
})

import { channelGroupOf } from './services/plannerDispatch'
test('channel groups: Blinkit/Hyperpure/Zomato one group per city; FirstClub split by city', () => {
  expect(channelGroupOf('Blinkit Hyderabad', '36AAFCG9846E1Z1')).toBe('Zomato · Blinkit, Hyperpure — Hyderabad')
  expect(channelGroupOf('Hyperpure Hyderabad', '36AAACZ0000A1Z1')).toBe('Zomato · Blinkit, Hyperpure — Hyderabad')
  expect(channelGroupOf('Zomato Hyperpure', '29AAACZ0000A1Z1')).toBe('Zomato · Blinkit, Hyperpure — Bangalore')
  expect(channelGroupOf('FirstClub Bangalore', '29AAGCF0834Q1Z1')).toBe('FirstClub — Bangalore')
  expect(channelGroupOf('FirstClub Hyderabad', '36AAGCF0834Q1Z1')).toBe('FirstClub — Hyderabad')
})

test('dispatch orders with outside: work totals per step since the oldest open PO came in', async () => {
  await connectDB()
  const ORG = 'planner-dispatch-work'
  const PlanCell = (await import('./models/PlanCell')).default
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'W', ourSku: 'MS-W', productLabel: 'W 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub Bangalore', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'W1',
    createdAt: new Date('2026-10-12T06:00:00Z'), dispatchTargetDate: new Date('2026-10-20T07:30:00Z'), lines: [{ clientSku: 'W', qty: 300, packSizeGrams: 500 }] })
  const cell = (step: any, date: string, plannedUnits: number, doneUnits: number | null) => PlanCell.create({ orgId: ORG, ourSku: 'MS-W', step, date, plannedUnits, doneUnits, updatedBy: 's' })
  await cell('filling_casing', '2026-10-10', 500, 500)   // before the PO came in: not counted
  await cell('filling_casing', '2026-10-13', 200, 150)
  await cell('filling_casing', '2026-10-30', 100, null)  // far outside the loaded days: still counted
  await cell('stickering', '2026-10-14', 300, 300)
  await cell('dispatch', '2026-10-20', 300, null)        // dispatch is not work

  const [row] = await dispatchOrders(ORG, '2026-10-14', NOW, 7, true)
  expect(row.workSince).toBe('2026-10-12')
  expect(row.work).toEqual({ filling_casing: { planned: 300, done: 150 }, stickering: { planned: 300, done: 300 } })
  const [plain] = await dispatchOrders(ORG, '2026-10-14', NOW)
  expect(plain.work).toBeUndefined()
})

test('will not ship: a PO line drops out of open demand and the aggregator, and its pop-up line says so', async () => {
  await connectDB()
  const ORG = 'planner-wont-ship'
  const PlanCell = (await import('./models/PlanCell')).default
  const { setSkip } = await import('./services/poLineSkip')
  const { poLines } = await import('./services/poLines')
  const { aggregatorPos } = await import('./services/poAggregator')
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'S1', ourSku: 'MS-S1', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'R5', ourSku: 'MS-R5', productLabel: 'Ragi 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit Bangalore', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'BK1',
    dispatchTargetDate: new Date('2026-10-20T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 40, packSizeGrams: 1000 }, { clientSku: 'R5', qty: 60, packSizeGrams: 500 }] })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-S1', step: 'dispatch', date: '2026-10-19', plannedUnits: 25, updatedBy: 's' })

  let lines = (await poLines(ORG, 'Asia/Kolkata', NOW, 'BK1', GSTIN))!.lines
  expect(lines.find(l => l.clientSku === 'S1')).toMatchObject({ ordered: 40, planned: 25, shipped: 0, remaining: 40, wontShip: false, grned: null })
  // GRN done: summed per client SKU over every GRN filed for this PO and client; a SKU the GRNs leave out reads 0, not null.
  const g = (sku: string, qty: number, hash: string) => ({ uploadedAt: NOW, uploadedBy: 's', fileHash: hash, parsedLines: [{ clientSku: sku, receivedQty: qty }] })
  await GrnReceipt.create({ orgId: ORG, poNumber: 'BK1', clientGstin: GSTIN, grns: [g('S1', 30, 'a'), g('S1', 6, 'b')] } as any)
  await GrnReceipt.create({ orgId: ORG, poNumber: 'BK1', clientGstin: 'OTHER', grns: [g('R5', 99, 'c')] } as any)
  lines = (await poLines(ORG, 'Asia/Kolkata', NOW, 'BK1', GSTIN))!.lines
  expect(lines.map(l => [l.clientSku, l.grned])).toEqual(expect.arrayContaining([['S1', 36], ['R5', 0]]))

  await setSkip(ORG, 'u', 'BK1', GSTIN, 'S1', true)
  lines = (await poLines(ORG, 'Asia/Kolkata', NOW, 'BK1', GSTIN))!.lines
  expect(lines.find(l => l.clientSku === 'S1')).toMatchObject({ remaining: 0, planned: 0, wontShip: true })
  const rows = await dispatchOrders(ORG, '2026-10-14', NOW, 7, true)
  expect(rows.find(r => r.ourSku === 'MS-S1')).toBeUndefined()   // nothing shipped, nothing owed: no order left
  expect(rows.find(r => r.ourSku === 'MS-R5')!.orders[0]).toMatchObject({ ordered: 60, owed: 60 })
  const [agg] = await aggregatorPos(ORG, 'Asia/Kolkata', '2026-10-14', '2026-10-25')
  expect(agg.members[0].owed).toBe(60)

  await setSkip(ORG, 'u', 'BK1', GSTIN, 'S1', false)
  expect((await poLines(ORG, 'Asia/Kolkata', NOW, 'BK1', GSTIN))!.lines.find(l => l.clientSku === 'S1')!.wontShip).toBe(false)
})

test('pop-up lines: an old completed Sales Order listing the same PO does not make the live one read as closed', async () => {
  await connectDB()
  const ORG = 'planner-popup-dup'
  const { poLines } = await import('./services/poLines')
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'C', ourSku: 'MS-C', productLabel: 'Chaat 100g', packSizeGrams: 100, status: 'confirmed' })
  const old = await PoDraft.create({ orgId: ORG, clientName: 'FirstClub', clientGstin: GSTIN, status: 'completed', createdBy: 's', poNumber: 'FC-1',
    createdAt: new Date('2026-10-01T06:00:00Z'), dispatchTargetDate: new Date('2026-10-05T07:30:00Z'), lines: [{ clientSku: 'C', qty: 200 }] })
  const live = await PoDraft.create({ orgId: ORG, clientName: 'FirstClub', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'FC-1',
    dispatchTargetDate: new Date('2026-10-20T07:30:00Z'), lines: [{ clientSku: 'C', qty: 200 }] })
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['FC-1'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'C', dispatchedUnits: 67 }] } as any)

  const byId = (await poLines(ORG, 'Asia/Kolkata', NOW, 'FC-1', GSTIN, String(live._id)))!
  expect(byId.closed).toBe(false)
  expect(byId.lines[0]).toMatchObject({ ordered: 200, shipped: 67, remaining: 133 })
  const guessed = (await poLines(ORG, 'Asia/Kolkata', NOW, 'FC-1', GSTIN))!
  expect(guessed.draftId).toBe(String(live._id))
  expect((await poLines(ORG, 'Asia/Kolkata', NOW, 'FC-1', GSTIN, String(old._id)))!.closed).toBe(true)
})

test('lines batch: several POs across clients in one call, same lines as one at a time; gated and bounded', async () => {
  await connectDB()
  const ORG = 'planner-lines-batch', NOW = new Date('2026-10-16T06:00:00Z'), OTHER = '36ZZZZZ9999Z1Z1'
  const { poLines, poLinesBatch } = await import('./services/poLines')
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'S1', ourSku: 'MS-S1', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, status: 'confirmed', mrp: 120 })
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: OTHER, clientSku: 'X9', ourSku: 'MS-S1', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, status: 'confirmed', mrp: 125 })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'B1',
    dispatchTargetDate: new Date('2026-10-20T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 40, packSizeGrams: 1000 }] })
  await PoDraft.create({ orgId: ORG, clientName: 'Firstclub', clientGstin: OTHER, status: 'review', createdBy: 's', poNumber: 'F1',
    dispatchTargetDate: new Date('2026-10-21T07:30:00Z'), lines: [{ clientSku: 'X9', qty: 15, packSizeGrams: 1000 }] })
  const out = await poLinesBatch(ORG, 'Asia/Kolkata', NOW, [{ poNumber: 'B1', clientGstin: GSTIN }, { poNumber: 'F1', clientGstin: OTHER }, { poNumber: 'NOPE', clientGstin: GSTIN }])
  expect(out.map(p => p.poNumber)).toEqual(['B1', 'F1', 'NOPE'])
  expect(out[0].lines).toEqual((await poLines(ORG, 'Asia/Kolkata', NOW, 'B1', GSTIN))!.lines)
  expect(out[1].lines![0]).toMatchObject({ ourSku: 'MS-S1', remaining: 15, mrp: 125 })
  expect(out[2].lines).toBeNull()
  const body = { pos: [{ poNumber: 'B1', clientGstin: GSTIN }] }
  expect((await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).post('/api/po/aggregator/lines-batch').send(body)).status).toBe(403)
  expect((await as({ roles: ['supervisor'], orgId: ORG, uid: 's' }).post('/api/po/aggregator/lines-batch').send({ pos: Array(151).fill(body.pos[0]) })).status).toBe(400)
  const ok = await as({ roles: ['supervisor'], orgId: ORG, uid: 's' }).post('/api/po/aggregator/lines-batch').send(body)
  expect(ok.status).toBe(200)
  expect(ok.body.pos[0].lines[0]).toMatchObject({ clientSku: 'S1', remaining: 40 })
})
