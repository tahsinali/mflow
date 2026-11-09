import { test, expect } from 'vitest'
import { fillFromRhythm, cellHours, rateRow, type EngineInput, type EngineSlot } from './services/plannerRhythm'
import type { FamilyCfg, SettingsCfg } from './services/plannerConfig'

// Wed 21 Oct 2026 = weekday 3.
const WED = '2026-10-21', THU = '2026-10-22', FRI = '2026-10-23'
const rates = { stickering: 500, batch_coding: 800, grinding: 200, mixing: 200, making: 20, hand_filling: 120 }
const fam = (id: string, over: Partial<FamilyCfg> = {}): FamilyCfg => ({ id, name: id, teamId: null, steps: [], filling: 'hand', rates, buyers: { raw: null, pack: null }, sort: 0, ...over })
const settings: SettingsCfg = {
  ffs: { rates: [{ packSizeGrams: 1000, roll: 600, pouch: 250 }, { packSizeGrams: 5000, roll: 300, pouch: 120 }], changeoverHours: 0.5 },
  small: { rates: [{ packSizeGrams: 100, rate: 200 }], dailyMax: 1500 },
  buffer: { teamId: null, weekday: 2, hours: 4 },
  workdayHours: 8,
}
let n = 0
const slot = (weekday: number, familyId: string, step: EngineSlot['step'], hours: number, assignees: string[], how: EngineSlot['how'] = 'hand'): EngineSlot =>
  ({ id: `s${++n}`, weekday, kind: 'work', familyId, step, how, task: null, assignees, hours })
const base = (over: Partial<EngineInput>): EngineInput => ({ dates: [WED, THU, FRI], products: [], families: [], settings, slots: [], demand: [], ...over })

test('hand filling: hours are each person’s — two people for 8 h make double; earliest due first; the rest is overflow', () => {
  const r = fillFromRhythm(base({
    families: [fam('B')],
    products: [{ ourSku: 'CLASSIC', familyId: 'B', packSizeGrams: 250, onRolls: false }, { ourSku: 'CHOCO', familyId: 'B', packSizeGrams: 250, onRolls: false }],
    slots: [slot(4, 'B', 'filling_casing', 8, ['shobha', 'sangeeta'])],        // Thu: 8 h × 120/h × 2 people = 1,920
    demand: [
      { ourSku: 'CLASSIC', soKey: 'fc', target: '2026-10-27', units: 1600 },
      { ourSku: 'CHOCO', soKey: 'blk', target: FRI, units: 1100 },
    ],
  }))
  const thu = r.cells.filter(c => c.date === THU && c.step === 'filling_casing')
  expect(thu.find(c => c.ourSku === 'CHOCO')!.plannedUnits).toBe(1100)            // due first
  expect(thu.find(c => c.ourSku === 'CLASSIC')!.plannedUnits).toBe(820)
  expect(thu[0].assignees).toEqual(['shobha', 'sangeeta'])
  expect(r.overflow).toEqual([{ familyId: 'B', ourSku: 'CLASSIC', step: 'filling_casing', units: 780, soKey: 'fc', by: '2026-10-27' }])
})

test('never fills an order after its due date', () => {
  const r = fillFromRhythm(base({
    families: [fam('B')],
    products: [{ ourSku: 'X', familyId: 'B', packSizeGrams: 250, onRolls: false }],
    slots: [slot(5, 'B', 'filling_casing', 8, ['a'])],                         // only a Friday slot
    demand: [{ ourSku: 'X', soKey: 'so', target: THU, units: 100 }],
  }))
  expect(r.cells).toEqual([])
  expect(r.overflow[0]).toMatchObject({ ourSku: 'X', units: 100, by: THU })
})

test('small machine: at most dailyMax packs a day, the rest goes to that day\'s hand slot', () => {
  const r = fillFromRhythm(base({
    families: [fam('S', { filling: 'small' })],
    products: [{ ourSku: 'TURMERIC', familyId: 'S', packSizeGrams: 100, onRolls: false }],
    slots: [slot(3, 'S', 'filling_casing', 6, ['laxmi']), slot(3, 'S', 'filling_casing', 8, ['shobha'], 'small')],
    demand: [{ ourSku: 'TURMERIC', soKey: 'hp', target: FRI, units: 2100 }],
  }))
  const wed = r.cells.filter(c => c.date === WED && c.step === 'filling_casing')
  expect(wed).toHaveLength(1)                                                   // one cell, both people on it
  expect(r.cells.find(c => c.date === WED && c.step === 'dispatch')).toMatchObject({ plannedUnits: 2100, assignees: [] })   // filled → dispatched that day
  expect(wed[0].plannedUnits).toBe(1500 + 600)                                  // machine capped at 1,500; 600 by hand
  expect(wed[0].assignees.sort()).toEqual(['laxmi', 'shobha'])
  expect(r.overflow).toEqual([])
})

test('FFS: roll vs pouch rate by pack size, and a changeover between products', () => {
  const r = fillFromRhythm(base({
    dates: [WED],
    families: [fam('F', { filling: 'ffs' })],
    products: [
      { ourSku: 'SHARB5~roll', familyId: 'F', packSizeGrams: 5000, onRolls: true },
      { ourSku: 'RAGI1', familyId: 'F', packSizeGrams: 1000, onRolls: false },
    ],
    slots: [slot(3, 'F', 'filling_casing', 8, ['mithun', 'navratan'], 'ffs')],
    demand: [
      { ourSku: 'SHARB5~roll', soKey: 'noice', target: THU, units: 1200 },     // 1,200 / 300 = 4 h
      { ourSku: 'RAGI1', soKey: 'fc', target: FRI, units: 1000 },              // 0.5 h changeover, 3.5 h × 250 = 875
    ],
  }))
  expect(r.cells.find(c => c.ourSku === 'SHARB5~roll')!.plannedUnits).toBe(1200)
  expect(r.cells.find(c => c.ourSku === 'RAGI1')!.plannedUnits).toBe(875)
  expect(r.overflow[0]).toMatchObject({ ourSku: 'RAGI1', units: 125 })
})

test('prep runs on or before the fill day; rolls skip pouch prep; mixing counts kg', () => {
  const r = fillFromRhythm(base({
    families: [fam('B', { steps: ['stickering', 'mixing'] })],
    products: [{ ourSku: 'P', familyId: 'B', packSizeGrams: 250, onRolls: false }, { ourSku: 'R~roll', familyId: 'B', packSizeGrams: 250, onRolls: true }],
    slots: [
      slot(4, 'B', 'filling_casing', 8, ['a']),          // Thu fill: 960 packs
      slot(5, 'B', 'stickering', 8, ['l']),              // Fri stickering — too late for Thu's fill
      slot(3, 'B', 'stickering', 1, ['l']),              // Wed: 500 packs
      slot(4, 'B', 'mixing', 1, ['m']),                  // Thu: 200 kg/h ÷ 0.25 kg = 800 packs
    ],
    demand: [{ ourSku: 'P', soKey: 'a', target: FRI, units: 900 }, { ourSku: 'R~roll', soKey: 'b', target: FRI, units: 60 }],
  }))
  const at = (sku: string, step: string) => r.cells.filter(c => c.ourSku === sku && c.step === step)
  expect(at('P', 'filling_casing')[0]).toMatchObject({ date: THU, plannedUnits: 900 })
  expect(at('P', 'stickering')).toEqual([{ ourSku: 'P', step: 'stickering', date: WED, plannedUnits: 500, assignees: ['l'] }])
  expect(at('R~roll', 'stickering')).toEqual([])                             // rolls: no pouch prep
  expect(at('P', 'mixing')[0].plannedUnits).toBe(800)                         // 1 h fills up on P (due order)
  expect(at('R~roll', 'mixing')).toEqual([])
  expect(r.overflow.filter(o => o.step === 'stickering')).toEqual([{ familyId: 'B', ourSku: 'P', step: 'stickering', units: 400, soKey: null, by: THU }])
  expect(r.overflow.filter(o => o.step === 'mixing').reduce((a, o) => a + o.units, 0)).toBe(160)
})

test('routine tasks land on their weekday', () => {
  const r = fillFromRhythm(base({ slots: [{ id: 'r', weekday: 6, kind: 'routine', familyId: null, step: null, how: 'hand', task: 'Stock count', assignees: ['s'], hours: 1 }], dates: [WED, '2026-10-24'] }))
  expect(r.tasks).toEqual([{ date: '2026-10-24', task: 'Stock count', assignees: ['s'], hours: 1 }])
})

test('hours and rate rows', () => {
  expect(rateRow(settings.ffs.rates, 5000)!.roll).toBe(300)
  expect(rateRow(settings.ffs.rates, 2000)!.packSizeGrams).toBe(1000)          // nearest
  const p = { ourSku: 'x', familyId: 'B', packSizeGrams: 250, onRolls: false }
  expect(cellHours('filling_casing', 1920, 'hand', fam('B'), p, settings, 2)).toBe(8)
  expect(cellHours('filling_casing', 1500, 'small', fam('S'), { ...p, packSizeGrams: 100 }, settings, 1)).toBe(7.5)
})

test('hours: small machine limited by its rhythm hours, the rest by hand; prep shortfall found', async () => {
  const { planHours, prepShortfalls } = await import('./services/plannerHours')
  const S = fam('S', { filling: 'small', rates: { ...rates, hand_filling: 100 } })
  const p = { ourSku: 'TUR', familyId: 'S', packSizeGrams: 100, onRolls: false }
  const h = planHours([WED], [{ ourSku: 'TUR', step: 'filling_casing', date: WED, plannedUnits: 800, assignees: ['op', 'hand'] }], new Map([['TUR', p]]), [S], settings,
    [{ weekday: 3, familyId: 'S', step: 'filling_casing', how: 'small', assignees: ['op'], hours: 3 }])
  expect(h.cells.get(`TUR|filling_casing|${WED}`)).toMatchObject({ machineUnits: 600, handUnits: 200, hours: 3 })   // 3 h × 200/h
  expect(h.people.get('op')).toEqual([3])
  expect(h.people.get('hand')).toEqual([2])                                                                        // 200 ÷ 100/h
  expect([...h.cells.get(`TUR|filling_casing|${WED}`)!.byPerson]).toEqual([['op', 3], ['hand', 2]])
  const B = fam('B', { steps: ['mixing'] })
  const q = { ourSku: 'P', familyId: 'B', packSizeGrams: 250, onRolls: false }
  expect(prepShortfalls([WED, THU], WED, [
    { ourSku: 'P', step: 'mixing', date: WED, plannedUnits: 800, assignees: [] },
    { ourSku: 'P', step: 'filling_casing', date: WED, plannedUnits: 960, assignees: [] },
  ], new Map([['P', q]]), [B])).toEqual([{ ourSku: 'P', step: 'mixing', units: 160, by: WED }])
})

test('hours: everyone on a machine run carries all of it, changeovers too (5 h with 4 people = 5 h each)', async () => {
  const { planHours } = await import('./services/plannerHours')
  const F = fam('F', { filling: 'ffs' })
  const a = { ourSku: 'A', familyId: 'F', packSizeGrams: 1000, onRolls: false }, b = { ourSku: 'B', familyId: 'F', packSizeGrams: 1000, onRolls: true }
  const h = planHours([WED], [
    { ourSku: 'A', step: 'filling_casing', date: WED, plannedUnits: 1500, assignees: ['m', 'n'] },   // 1,500 / 250 = 6 h
    { ourSku: 'B', step: 'filling_casing', date: WED, plannedUnits: 600, assignees: ['m', 'n'] },    // 600 / 600 = 1 h
  ], new Map([['A', a], ['B', b]]), [F], settings, [])
  expect(h.ffs.hours[0]).toBe(7.5)                       // 6 + 1 + one 0.5 h changeover
  expect(h.people.get('m')).toEqual([7.5])               // the whole run each
  expect(h.people.get('n')).toEqual([7.5])
  expect(h.cells.get(`A|filling_casing|${WED}`)!.byPerson.get('n')).toBe(6)
})

test('an All-families stickering slot does every family\'s pouch prep, earliest fill first, and skips rolls', () => {
  const r = fillFromRhythm(base({
    families: [fam('B', { steps: ['stickering'] }), fam('S', { steps: ['stickering'], filling: 'hand' }), fam('F', { steps: ['stickering'] })],
    products: [
      { ourSku: 'PAN', familyId: 'B', packSizeGrams: 250, onRolls: false },
      { ourSku: 'TUR', familyId: 'S', packSizeGrams: 100, onRolls: false },
      { ourSku: 'NOI~roll', familyId: 'F', packSizeGrams: 1000, onRolls: true },
    ],
    slots: [
      slot(3, 'all', 'stickering', 2, ['laxmi']),                // Wed: 2 h × 500/h = 1,000 stickers for everyone
      slot(4, 'B', 'filling_casing', 2, ['a']), slot(4, 'S', 'filling_casing', 2, ['b']), slot(4, 'F', 'filling_casing', 2, ['c']),
    ],
    demand: [
      { ourSku: 'PAN', soKey: '1', target: FRI, units: 200 }, { ourSku: 'TUR', soKey: '2', target: FRI, units: 200 },
      { ourSku: 'NOI~roll', soKey: '3', target: FRI, units: 200 },
    ],
  }))
  const st = r.cells.filter(c => c.step === 'stickering')
  expect(st.map(c => [c.ourSku, c.date, c.plannedUnits, c.assignees])).toEqual([['PAN', WED, 200, ['laxmi']], ['TUR', WED, 200, ['laxmi']]])
  expect(r.overflow.filter(o => o.step === 'stickering')).toEqual([])
})

test('FFS pack sizes: a slot runs only its sizes, in its order, ahead of earlier-due other sizes; an unrun size is overflow', () => {
  const sized = (weekday: number, hours: number, packSizes: number[]): EngineSlot => ({ ...slot(weekday, 'N', 'filling_casing', hours, ['m'], 'ffs'), packSizes })
  const r = fillFromRhythm(base({
    families: [fam('N', { filling: 'ffs' })],
    products: [
      { ourSku: 'S1~roll', familyId: 'N', packSizeGrams: 1000, onRolls: true },
      { ourSku: 'S5~roll', familyId: 'N', packSizeGrams: 5000, onRolls: true },
      { ourSku: 'S4~roll', familyId: 'N', packSizeGrams: 400, onRolls: true },
    ],
    // Wed: 5 kg then 1 kg, 1.5 h — 5 kg takes 1 h, the switch 0.5 h, so no 1 kg. Thu: 1 kg only.
    slots: [sized(3, 1.5, [5000, 1000]), sized(4, 2, [1000])],
    demand: [
      { ourSku: 'S1~roll', soKey: 'a', target: THU, units: 600 },
      { ourSku: 'S5~roll', soKey: 'b', target: FRI, units: 300 },
      { ourSku: 'S1~roll', soKey: 'c', target: FRI, units: 600 },
      { ourSku: 'S4~roll', soKey: 'd', target: FRI, units: 100 },     // 400 g is never run: not filled in time
    ],
  }))
  const at = (sku: string, date: string) => r.cells.find(c => c.ourSku === sku && c.date === date && c.step === 'filling_casing')?.plannedUnits ?? 0
  expect(at('S5~roll', WED)).toBe(300)
  expect(at('S1~roll', WED)).toBe(0)
  expect(at('S1~roll', THU)).toBe(1200)
  expect(r.overflow).toEqual([{ familyId: 'N', ourSku: 'S4~roll', step: 'filling_casing', units: 100, soKey: 'd', by: FRI }])
})

test('fillAhead: a family fills only orders due today + N days; one beyond the last day + N is not overflow', () => {
  const SAT = '2026-10-24'
  const r = fillFromRhythm(base({
    dates: [WED, THU],
    families: [fam('N', { filling: 'ffs', fillAhead: 1 })],
    products: [{ ourSku: 'S1~roll', familyId: 'N', packSizeGrams: 1000, onRolls: true }],
    slots: [slot(3, 'N', 'filling_casing', 8, ['m'], 'ffs'), slot(4, 'N', 'filling_casing', 8, ['m'], 'ffs')],
    demand: [
      { ourSku: 'S1~roll', soKey: 'wed', target: WED, units: 100 },
      { ourSku: 'S1~roll', soKey: 'thu', target: THU, units: 200 },
      { ourSku: 'S1~roll', soKey: 'fri', target: FRI, units: 300 },   // Wed + 1 = Thu: waits for Thu's fill
      { ourSku: 'S1~roll', soKey: 'sat', target: SAT, units: 400 },   // after Thu + 1: a later fill, not late
    ],
  }))
  const at = (date: string) => r.cells.find(c => c.date === date && c.step === 'filling_casing')?.plannedUnits ?? 0
  expect(at(WED)).toBe(300)
  expect(at(THU)).toBe(300)
  // A fillAhead family (NOICE) ships each order on its own due day: Wed packs Wed + Thu, 100 goes Wed, 200 Thu.
  const out = (date: string) => r.cells.find(c => c.date === date && c.step === 'dispatch')?.plannedUnits ?? 0
  expect([out(WED), out(THU), out(FRI)]).toEqual([100, 200, 0])   // Fri is past this 2-day window
  expect(r.overflow).toEqual([])
})
