import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import { openPoBook, plannerStateOf, closePos, reopenMemberPo, recentlyClosedPos } from './services/openPoBook'
import { openDemand } from './services/plannerDemand'

const ORG = 'open-po-book'
const TZ = 'Asia/Kolkata'
const NOW = new Date('2026-10-18T06:00:00Z')   // 18 Oct IST
const at = (d: string) => new Date(`${d}T07:30:00Z`)
const run = (po: string, target: string | null, expiry: string | null, extra: Record<string, unknown> = {}) => PoDraft.create({
  orgId: ORG, clientName: 'Zomato Hyperpure Private Limited', clientGstin: 'G1', status: 'review', createdBy: 's', poNumber: po,
  createdAt: at('2026-10-01'), ...(target ? { dispatchTargetDate: at(target) } : {}), ...(expiry ? { poExpiryDate: at(expiry) } : {}),
  sourcePos: [{ poNumber: po, clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10 }] }],
  lines: [{ clientSku: 'S1', qty: 10, productLabel: 'Ragi 1kg', packSizeGrams: 1000 }], ...extra,
})

beforeEach(async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
})

describe('plannerStateOf', () => {
  it('says why a PO is or is not in the plan', () => {
    expect(plannerStateOf(5, '2026-10-20', null, '2026-10-18')).toBe('due')
    expect(plannerStateOf(5, '2026-10-10', '2026-10-19', '2026-10-18')).toBe('late_open')
    expect(plannerStateOf(5, '2026-10-10', '2026-10-15', '2026-10-18')).toBe('late_expired')
    expect(plannerStateOf(5, null, null, '2026-10-18')).toBe('undated')
    expect(plannerStateOf(0, '2026-10-20', null, '2026-10-18')).toBe('shipped')
  })
})

describe('openPoBook', () => {
  it('lists every open PO, and "counted" is exactly what the planner plans', async () => {
    await run('DUE', '2026-10-20', null)
    await run('LATE-OPEN', '2026-10-10', '2026-10-19')
    await run('LATE-GONE', '2026-10-05', '2026-10-07')
    await run('UNDATED', null, null)
    await run('CLOSED', '2026-10-20', null)
    await PoCloseout.create({ orgId: ORG, poNumber: 'CLOSED', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: NOW })

    const { rows } = await openPoBook(ORG, TZ, NOW)
    expect(rows.map(r => r.poNumber).sort()).toEqual(['DUE', 'LATE-GONE', 'LATE-OPEN', 'UNDATED'])
    const due = rows.find(r => r.poNumber === 'DUE')!
    expect(due).toMatchObject({ remainingUnits: 10, remainingKg: 10, client: 'Zomato Hyperpure', counted: true })
    expect(rows.find(r => r.poNumber === 'LATE-GONE')).toMatchObject({ daysLate: 13, planner: 'late_expired', counted: false })

    const planned = new Set((await openDemand(ORG, TZ, NOW)).flatMap(r => r.sos.flatMap(s => s.poNumbers)))
    expect(new Set(rows.filter(r => r.counted).map(r => r.poNumber))).toEqual(planned)
  })
})

describe('close and reopen', () => {
  it('closes several POs with one reason, skips one already closed, and reopens a run the close completed', async () => {
    const a = await run('A', '2026-10-10', null)
    await run('B', '2026-10-10', null)
    const r = await closePos(ORG, 'uid-1', [{ poNumber: 'A', clientGstin: 'G1' }, { poNumber: 'B', clientGstin: 'G1' }], 'Client cancelled', NOW)
    expect(r.closed).toEqual(['A', 'B'])
    expect(((await PoDraft.findById(a._id).lean()) as any).status).toBe('completed')
    expect((await closePos(ORG, 'uid-1', [{ poNumber: 'A', clientGstin: 'G1' }], 'again', NOW)).skipped).toEqual([{ poNumber: 'A', clientGstin: 'G1', reason: 'already_closed' }])
    expect((await recentlyClosedPos(ORG, 30, NOW)).find(x => x.poNumber === 'A')).toMatchObject({ note: 'Client cancelled' })

    expect(await reopenMemberPo(ORG, 'A', 'G1')).toBe('ok')
    expect(((await PoDraft.findById(a._id).lean()) as any).status).toBe('review')
    expect(await PoCloseout.exists({ orgId: ORG, poNumber: 'A' })).toBeNull()
    expect(await reopenMemberPo(ORG, 'A', 'G1')).toBe('not_closed')
    expect((await openPoBook(ORG, TZ, NOW)).rows.map(x => x.poNumber)).toEqual(['A'])
  })
})

it('open POs route: every role gets the PO PDF link (the client\'s own document, Tahsin 2026-11-18)', async () => {
  const { connectDB } = await import('./db')
  const PoDraftM = (await import('./models/PoDraft')).default
  const { as } = await import('./test/http')
  await connectDB()
  const ORG = 'open-po-pdf'
  await PoDraftM.create({ orgId: ORG, clientName: 'C', clientGstin: '29ABCDE1234F1Z5', status: 'review', createdBy: 's', poNumber: 'PDF1',
    dispatchTargetDate: new Date('2026-11-20T07:30:00Z'), lines: [{ clientSku: 'A', qty: 5 }],
    sourcePos: [{ poNumber: 'PDF1', clientGstin: '29ABCDE1234F1Z5', fileUrl: 'https://files.example/po.pdf', lines: [{ clientSku: 'A', qty: 5 }] }] })
  const url = async (roles: string[]) => (await as({ roles, orgId: ORG, uid: 'u' }).get('/api/challans/open-pos')).body.rows?.find((r: any) => r.poNumber === 'PDF1')?.poFileUrl
  expect(await url(['plant_manager'])).toBe('https://files.example/po.pdf')
  expect(await url(['hr'])).toBe('https://files.example/po.pdf')
})
