import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import { applyVoid, loadVoidPos } from './services/voidPos'
import { dispatchOrders } from './services/plannerDispatch'
import { closePos, reopenMemberPo, openPoBook } from './services/openPoBook'

const GSTIN = '29ABCDE1234F1Z5'
const NOW = new Date('2026-10-16T06:00:00Z')
const v = (keys: string[], kept: Record<string, Record<string, number>> = {}) => ({ has: (p: string, g: string) => keys.includes(`${p}|${g}`), kept: (p: string, g: string) => (kept[`${p}|${g}`] ? new Map(Object.entries(kept[`${p}|${g}`])) : undefined), size: keys.length + Object.keys(kept).length })

test('applyVoid: a wholly void run goes; a mixed run keeps only its live POs and re-sums its lines', () => {
  const run = { poNumber: 'A + B', clientGstin: 'G', sourcePos: [
    { poNumber: 'A', clientGstin: 'G', lines: [{ clientSku: 'X', qty: 10 }, { clientSku: 'Y', qty: 5 }] },
    { poNumber: 'B', clientGstin: 'G', lines: [{ clientSku: 'X', qty: 7 }] },
  ], lines: [{ clientSku: 'X', qty: 17, productLabel: 'X 1kg' }, { clientSku: 'Y', qty: 5, productLabel: 'Y' }] }
  const single = { poNumber: 'C', clientGstin: 'G', lines: [{ clientSku: 'X', qty: 3 }] }
  const out = applyVoid([structuredClone(run), structuredClone(single)], v(['A|G', 'C|G'])) as any[]
  expect(out).toHaveLength(1)
  expect(out[0].sourcePos.map((s: any) => s.poNumber)).toEqual(['B'])
  expect(out[0].lines).toEqual([{ clientSku: 'X', qty: 7, productLabel: 'X 1kg' }])   // Y only came from A: gone
  expect(applyVoid([structuredClone(run)], v(['A|G', 'B|G']))).toEqual([])
  expect(applyVoid([structuredClone(run)], v([]))[0]).toEqual(run)
})

test('applyVoid: when the caller did not load each PO’s lines, the run’s lines are left as they are', () => {
  const run = { poNumber: 'A + B', clientGstin: 'G', sourcePos: [{ poNumber: 'A', clientGstin: 'G' }, { poNumber: 'B', clientGstin: 'G' }], lines: [{ clientSku: 'X', qty: 17 }] }
  const out = applyVoid([run], v(['A|G'])) as any[]
  expect(out[0].sourcePos.map((s: any) => s.poNumber)).toEqual(['B'])
  expect(out[0].lines).toEqual([{ clientSku: 'X', qty: 17 }])
})

test('client cancelled / duplicate: the PO leaves dispatch and the open PO book; other close reasons do not; reopen brings it back', async () => {
  await connectDB()
  const ORG = 'void-po'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GSTIN, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 500g', packSizeGrams: 500, status: 'confirmed' })
  const line = (qty: number) => ({ clientSku: 'A', qty, packSizeGrams: 500 })
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'P1 + P2',
    dispatchTargetDate: new Date('2026-10-17T07:30:00Z'), lines: [line(300)],
    sourcePos: [{ poNumber: 'P1', clientGstin: GSTIN, lines: [line(100)] }, { poNumber: 'P2', clientGstin: GSTIN, lines: [line(200)] }] })
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'DUP',
    dispatchTargetDate: new Date('2026-10-18T07:30:00Z'), lines: [line(50)] })
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub', clientGstin: GSTIN, status: 'review', createdBy: 's', poNumber: 'WNF',
    dispatchTargetDate: new Date('2026-10-18T07:30:00Z'), lines: [line(40)] })
  const ordered = async () => (await dispatchOrders(ORG, '2026-10-14', NOW, 7, true)).flatMap(r => r.orders).map(o => [o.poNumbers.join(','), o.ordered]).sort()

  expect(await ordered()).toEqual([['DUP', 50], ['P1,P2', 300], ['WNF', 40]])
  await closePos(ORG, 'u1', [{ poNumber: 'P1', clientGstin: GSTIN }], 'Client cancelled')
  await closePos(ORG, 'u1', [{ poNumber: 'DUP', clientGstin: GSTIN }], 'Duplicate / entered by mistake')
  await closePos(ORG, 'u1', [{ poNumber: 'WNF', clientGstin: GSTIN }], 'Will not fulfill')
  expect((await loadVoidPos(ORG)).size).toBe(2)
  // P1 is gone from its run (only P2's 200 left); DUP is gone; WNF is an ordinary close (nothing shipped → off this tab).
  expect(await ordered()).toEqual([['P2', 200]])
  expect((await openPoBook(ORG, 'Asia/Kolkata', NOW)).rows.map((r: any) => r.poNumber).sort()).toEqual(['P2'])

  expect(await reopenMemberPo(ORG, 'P1', GSTIN)).toBe('ok')
  expect(await ordered()).toEqual([['P1,P2', 300]])
})
