import { POUCH_PREP, weekdayOf, daysBetween, type Step } from './plannerMath'
import type { FamilyCfg, SettingsCfg, RateRow } from './plannerConfig'

// Fill from rhythm (rhythm plan, decision 5). Pure: no I/O, every rule unit-tested in test-planner-rhythm.
//
// Filling drives. For each day, each family's filling slots take open demand, earliest due first and one
// product at a time (so a flavour stays in one run), and never fill an order after its due date:
//   - by hand:        hours × the family's hand rate × people. A hand slot's hours are EACH person's: speed is per
//                     person, so two people for 4 h make double (Tahsin 2026-10-17, final). Machine slots differ:
//                     the machine sets the speed, so its hours are machine hours — and each person on it is busy for
//                     all of them (Tahsin 2026-10-17: 5 h with 4 people = 5 h off each person's day)
//   - FFS:            machine hours at the roll or pouch rate for the pack size; every switch of product within
//                     the day (across that day's FFS slots) costs the changeover time
//   - small machine:  machine hours, and at most `dailyMax` packs a day across its slots — the rest waits for
//                     a by-hand filling slot (machine slots are filled before hand slots each day)
// A family with fillAhead fills only orders due within that many days of the fill day (NOICE: today + tomorrow,
// one batch arrives a day, due 3 days on). An order beyond the last day + fillAhead is for a later fill, not late.
// A slot with pack sizes runs only those sizes, one after the other in its order (all of the first size's open
// demand, earliest due first, then the next) — two sizes a day keeps the FFS changeovers down. An order whose size
// is not run before its due date shows as not filled in time.
// Every fill is dispatched the same day (a Dispatch cell, same units); a fillAhead family's on the order's due date.
// Then each prep / grinding / mixing slot takes what those fills need, on or before the fill day, earliest
// slot first. Pouch prep is skipped for rolls. Whatever finds no room is overflow.

export interface EngineProduct { ourSku: string; familyId: string; packSizeGrams: number | null; onRolls: boolean }
// overdue: the order's own target (past); `target` is then the PO's expiry — the last day it can still be filled. An
// overdue order is filled first (sorted by its old target) and dispatched the day it is filled.
export interface EngineDemand { ourSku: string; soKey: string; target: string; units: number; overdue?: string }
// packSizes (filling only): the sizes this slot runs, in running order; empty = any size.
export interface EngineSlot { id: string; weekday: number; kind: 'work' | 'routine'; familyId: string | null; step: Step | null; how: 'hand' | 'ffs' | 'small'; task: string | null; assignees: string[]; hours: number; packSizes?: number[] }
export interface EngineInput {
  dates: string[]                // days to fill, ascending (today or later)
  products: EngineProduct[]
  families: FamilyCfg[]
  settings: SettingsCfg
  slots: EngineSlot[]
  demand: EngineDemand[]         // what is still to be filled, net of filling already done / planned by hand
  // Prep still owed for fills planned elsewhere (Plan like last week's overtime pass): taken like a fill's prep,
  // on or before `by`, after this run's own fills. No filling or dispatch comes of it.
  prepNeeds?: { ourSku: string; step: Step; by: string; units: number }[]
}
export interface EngineCell { ourSku: string; step: Step; date: string; plannedUnits: number; assignees: string[] }
export interface EngineTask { date: string; task: string; assignees: string[]; hours: number }
export interface EngineOverflow { familyId: string; ourSku: string; step: Step; units: number; soKey: string | null; by: string }
export interface EngineResult { cells: EngineCell[]; tasks: EngineTask[]; overflow: EngineOverflow[] }

const EPS = 1e-9
// A stickering / batch-coding slot for every family at once (RhythmSlot.familyId).
export const ALL_FAMILIES = 'all'

/** The row for a pack size: exact match, else the nearest size (a missing row should not stop the plan). */
export function rateRow(rows: RateRow[], packSizeGrams: number | null): RateRow | null {
  if (!rows.length) return null
  if (packSizeGrams == null) return rows[0]
  return rows.find(r => r.packSizeGrams === packSizeGrams)
    ?? [...rows].sort((a, b) => Math.abs(a.packSizeGrams - packSizeGrams) - Math.abs(b.packSizeGrams - packSizeGrams))[0]
}

/** Packs one slot hour gives for a step (machine slots: per machine; hand: per person). */
export function packsPerHour(step: Step, how: EngineSlot['how'], fam: FamilyCfg, p: EngineProduct, s: SettingsCfg): number {
  if (step === 'filling_casing') {
    if (how === 'ffs') { const r = rateRow(s.ffs.rates, p.packSizeGrams); return (p.onRolls ? r?.roll : r?.pouch) ?? 0 }
    if (how === 'small') return rateRow(s.small.rates, p.packSizeGrams)?.rate ?? 0
    return fam.rates.hand_filling
  }
  if (step === 'grinding' || step === 'mixing' || step === 'making') {
    const kgPerPack = (p.packSizeGrams ?? 1000) / 1000   // rate is kg per hour
    return fam.rates[step] / kgPerPack
  }
  if (step === 'stickering' || step === 'batch_coding') return fam.rates[step]
  return 0
}

/** Hours a planned cell takes (per person for hand work; machine hours for a machine fill). */
export function cellHours(step: Step, units: number, how: EngineSlot['how'], fam: FamilyCfg, p: EngineProduct, s: SettingsCfg, people: number): number {
  const rate = packsPerHour(step, how, fam, p, s)
  if (!rate || !units) return 0
  return how === 'hand' ? units / rate / Math.max(1, people) : units / rate
}

interface Fill { ourSku: string; date: string; units: number; due: string }

export function fillFromRhythm(inp: EngineInput): EngineResult {
  const fam = new Map(inp.families.map(f => [f.id, f]))
  const prod = new Map(inp.products.map(p => [p.ourSku, p]))
  const cells = new Map<string, EngineCell>()
  const overflow: EngineOverflow[] = []
  const put = (ourSku: string, step: Step, date: string, units: number, assignees: string[]) => {
    if (units <= 0) return
    const k = `${ourSku}|${step}|${date}`
    const c = cells.get(k) ?? { ourSku, step, date, plannedUnits: 0, assignees: [] }
    c.plannedUnits += units
    for (const a of assignees) if (!c.assignees.includes(a)) c.assignees.push(a)
    cells.set(k, c)
  }
  const slotsOn = (date: string, familyId: string, step: Step) =>
    inp.slots.filter(s => s.kind === 'work' && s.weekday === weekdayOf(date) && s.familyId === familyId && s.step === step)

  // ---- filling -----------------------------------------------------------------------------------
  const left = inp.demand
    .filter(d => d.units > 0 && prod.has(d.ourSku) && fam.has(prod.get(d.ourSku)!.familyId))
    .map(d => ({ ...d }))
    .sort((a, b) => (a.overdue ?? a.target).localeCompare(b.overdue ?? b.target) || a.ourSku.localeCompare(b.ourSku) || a.soKey.localeCompare(b.soKey))
  const fills: Fill[] = []
  for (const date of inp.dates) {
    let smallLeft = inp.settings.small.dailyMax
    let ffsLast: string | null = null
    for (const f of inp.families) {
      const order = { ffs: 0, small: 1, hand: 2 }
      const slots = slotsOn(date, f.id, 'filling_casing').sort((a, b) => order[a.how] - order[b.how])
      for (const slot of slots) {
        let hours = slot.hours
        const sizes = slot.packSizes ?? []
        const queue = sizes.length ? sizes.flatMap(g => left.filter(d => prod.get(d.ourSku)!.packSizeGrams === g)) : left
        for (const d of queue) {
          if (hours <= EPS) break
          if (d.units <= 0 || d.target < date || prod.get(d.ourSku)!.familyId !== f.id) continue
          if (f.fillAhead != null && !d.overdue && daysBetween(date, d.target) > f.fillAhead) continue
          const p = prod.get(d.ourSku)!
          const rate = packsPerHour('filling_casing', slot.how, f, p, inp.settings) * (slot.how === 'hand' ? Math.max(1, slot.assignees.length) : 1)
          if (rate <= 0) continue
          if (slot.how === 'ffs' && ffsLast !== null && ffsLast !== d.ourSku) {
            if (hours <= inp.settings.ffs.changeoverHours + EPS) break
            hours -= inp.settings.ffs.changeoverHours
            ffsLast = null   // the changeover is paid; the next pack decides the new product
          }
          let take = Math.min(d.units, Math.floor(hours * rate + EPS))
          if (slot.how === 'small') take = Math.min(take, smallLeft)
          if (take <= 0) { if (slot.how === 'small' && smallLeft <= 0) break; continue }
          d.units -= take
          hours -= take / rate
          if (slot.how === 'small') smallLeft -= take
          if (slot.how === 'ffs') ffsLast = d.ourSku
          put(d.ourSku, 'filling_casing', date, take, slot.assignees)
          fills.push({ ourSku: d.ourSku, date, units: take, due: d.overdue ? date : d.target })
        }
      }
    }
  }
  // A Dispatch cell per fill, nobody assigned (Tahsin 2026-10-17). What is filled goes out the same day — except a
  // family that packs ahead for a set window (fillAhead: NOICE, today + tomorrow), whose orders each ship on their
  // own due date (a due date past the last day is left for that window's plan).
  for (const f of fills) {
    const ahead = fam.get(prod.get(f.ourSku)!.familyId)?.fillAhead != null
    const day = ahead ? f.due : f.date
    if (inp.dates.includes(day)) put(f.ourSku, 'dispatch', day, f.units, [])
  }
  const lastDay = inp.dates[inp.dates.length - 1]
  const later = (d: EngineDemand) => { const a = fam.get(prod.get(d.ourSku)!.familyId)!.fillAhead; return a != null && !!lastDay && daysBetween(lastDay, d.target) > a }
  for (const d of left) if (d.units > 0 && !later(d)) overflow.push({ familyId: prod.get(d.ourSku)!.familyId, ourSku: d.ourSku, step: 'filling_casing', units: d.units, soKey: d.soKey, by: d.target })

  // ---- prep / grinding / mixing for those fills, on or before the fill day ---------------------------
  // Fills are taken in date order across all families, so a shared 'All families' slot (pouch prep for every
  // product in one go) serves the earliest fills first. A slot's hours are shared by every fill it serves.
  const room = new Map<string, number>()   // slot id + date → hours left
  for (const step of ['stickering', 'batch_coding', 'grinding', 'mixing', 'making'] as Step[]) {
    const owed = (inp.prepNeeds ?? []).filter(x => x.step === step && prod.has(x.ourSku) && fam.has(prod.get(x.ourSku)!.familyId))
      .map(x => ({ ourSku: x.ourSku, date: x.by, units: x.units, due: x.by }))
    const mine = [...fills, ...owed]
      .map((fill, i) => ({ fill, i, p: prod.get(fill.ourSku)!, f: fam.get(prod.get(fill.ourSku)!.familyId)! }))
      .filter(x => x.f.steps.includes(step) && !(x.p.onRolls && POUCH_PREP.includes(step)))
      .sort((a, b) => a.fill.date.localeCompare(b.fill.date) || inp.families.indexOf(a.f) - inp.families.indexOf(b.f) || a.i - b.i)
    for (const { fill, p, f } of mine) {
      let need = fill.units
      for (const date of inp.dates) {
        if (date > fill.date || need <= 0) break
        const slots = [...slotsOn(date, f.id, step), ...(POUCH_PREP.includes(step) ? slotsOn(date, ALL_FAMILIES, step) : [])]
        for (const slot of slots) {
          if (need <= 0) break
          const k = `${slot.id}|${date}`
          const hours = room.get(k) ?? slot.hours
          const rate = packsPerHour(step, 'hand', f, p, inp.settings) * Math.max(1, slot.assignees.length)
          const take = Math.min(need, Math.floor(hours * rate + EPS))
          if (take <= 0) continue
          need -= take
          room.set(k, hours - take / rate)
          put(fill.ourSku, step, date, take, slot.assignees)
        }
      }
      if (need > 0) overflow.push({ familyId: f.id, ourSku: fill.ourSku, step, units: need, soKey: null, by: fill.date })
    }
  }

  // ---- routine tasks -------------------------------------------------------------------------------
  const tasks: EngineTask[] = []
  for (const date of inp.dates) for (const s of inp.slots)
    if (s.kind === 'routine' && s.weekday === weekdayOf(date) && s.task) tasks.push({ date, task: s.task, assignees: [...s.assignees], hours: s.hours })

  return { cells: [...cells.values()], tasks, overflow }
}
