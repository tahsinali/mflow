import PlanCrew, { type SectionKey } from '../models/PlanCrew'
import PlanCell from '../models/PlanCell'
import PlanTask from '../models/PlanTask'
import PlannerProduct from '../models/PlannerProduct'
import PlannerFamily from '../models/PlannerFamily'
import PlannerTeam from '../models/PlannerTeam'
import PlannerSettings from '../models/PlannerSettings'
import RhythmSlot from '../models/RhythmSlot'
import { enrolledWorkers, employedOn } from './attendanceCalendar'
import { shiftDate } from './attendanceCalendar'
import { hrHours, plannerSettings } from './plannerConfig'
import { isGuest, guestName, normalizeGuest, GUEST_PREFIX, type Step } from './plannerMath'

// The Work tab's Who row (Tahsin 2026-11-06, build stage 3): one crew per section per day. See models/PlanCrew.
type Filling = 'hand' | 'ffs' | 'small'
const FILLING_SECTIONS: Filling[] = ['ffs', 'small', 'hand']

/** The section a cell belongs to. Filling splits by the family's machine; a product in no family is filled by hand. */
export function sectionOf(step: Step, filling: Filling | null | undefined): SectionKey | null {
  if (step === 'dispatch') return null
  if (step === 'filling_casing') return filling ?? 'hand'
  return step
}
export const stepOfSection = (s: SectionKey): Step => ((FILLING_SECTIONS as string[]).includes(s) ? 'filling_casing' : s as Step)

/** ourSku → its family's filling, for the products given (missing = no family = by hand). */
export async function fillingOf(orgId: string, skus: string[]): Promise<Map<string, Filling>> {
  if (!skus.length) return new Map()
  const prods = await PlannerProduct.find({ orgId, ourSku: { $in: skus } }).select('ourSku familyId').lean() as any[]
  const famIds = [...new Set(prods.map(p => p.familyId).filter(Boolean))]
  const fams = new Map((famIds.length ? await PlannerFamily.find({ orgId, _id: { $in: famIds } }).select('filling').lean() : []).map((f: any) => [String(f._id), (f.filling ?? 'hand') as Filling]))
  return new Map(prods.map(p => [p.ourSku as string, (p.familyId ? fams.get(String(p.familyId)) : undefined) ?? 'hand']))
}

export interface CrewDto { section: SectionKey; date: string; assignees: string[] }
export async function crewsFor(orgId: string, dates: string[]): Promise<CrewDto[]> {
  const rows = await PlanCrew.find({ orgId, date: { $in: dates } }).select('sectionKey date assignees').lean() as any[]
  return rows.map(r => ({ section: r.sectionKey, date: r.date, assignees: r.assignees ?? [] }))
}

export type CrewError = 'unknown_assignee' | 'past_day'
/**
 * Works out each day's crew. Employees must be on the roster; on a day they are not employed they are left off when
 * several days are set at once, and refused when only one is. skipOffs (Same all week) also leaves each employee off
 * on their weekly off day from HR. People not in MFlow have no HR days, so they stay on every day.
 */
export async function crewDays(orgId: string, today: string, dates: string[], assignees: string[], skipOffs: boolean): Promise<{ days: { date: string; assignees: string[] }[] } | { error: CrewError }> {
  if (dates.some(d => d < today)) return { error: 'past_day' }
  const staff = assignees.filter(a => !isGuest(a))
  const [workers, hr] = await Promise.all([staff.length ? enrolledWorkers(orgId) : Promise.resolve([]), skipOffs && staff.length ? hrHours(orgId, dates) : Promise.resolve(new Map())])
  const w = new Map(workers.map(x => [x.userId, x]))
  if (staff.some(a => !w.has(a))) return { error: 'unknown_assignee' }
  if (dates.length === 1 && staff.some(a => !employedOn(w.get(a)!, dates[0]))) return { error: 'unknown_assignee' }
  return {
    days: dates.map(date => {
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay()
      return {
        date,
        assignees: assignees.filter(a => {
          if (isGuest(a)) return true
          if (!employedOn(w.get(a)!, date)) return false
          return !(skipOffs && hr.get(date.slice(0, 7))?.get(a)?.weeklyOffDay === weekday)
        }),
      }
    }),
  }
}

/** Saves the crews and copies each onto that section's cells for the day. Cells split by person keep their people. */
export async function saveCrews(orgId: string, uid: string, section: SectionKey, days: { date: string; assignees: string[] }[], source?: 'rhythm' | 'auto'): Promise<{ cells: number }> {
  if (!days.length) return { cells: 0 }
  // A person's save takes the crew over from Plan the week, so a replan keeps it.
  const update = (assignees: string[]): any => (source ? { $set: { assignees, updatedBy: uid, source } } : { $set: { assignees, updatedBy: uid }, $unset: { source: 1 } })
  await PlanCrew.bulkWrite(days.map((d): any => d.assignees.length
    ? { updateOne: { filter: { orgId, sectionKey: section, date: d.date }, update: update(d.assignees), upsert: true } }
    : { deleteOne: { filter: { orgId, sectionKey: section, date: d.date } } }), { ordered: false })
  // A name typed back in after Setup removed it is wanted again: back on the suggestions.
  const guests = [...new Set(days.flatMap(d => d.assignees).filter(isGuest))]
  if (guests.length) await PlannerSettings.updateOne({ orgId }, { $pull: { removedNames: { $in: guests } } })

  const step = stepOfSection(section)
  const cells = await PlanCell.find({ orgId, step, date: { $in: days.map(d => d.date) } }).select('ourSku date shares plannedUnits doneUnits').lean() as any[]
  const fill = step === 'filling_casing' ? await fillingOf(orgId, [...new Set(cells.map(c => c.ourSku as string))]) : null
  const crewOf = new Map(days.map(d => [d.date, d.assignees]))
  const ops: any[] = []
  for (const c of cells) {
    if (fill && (fill.get(c.ourSku) ?? 'hand') !== section) continue
    if ((c.shares ?? []).length) continue
    const assignees = crewOf.get(c.date)!
    const filter = { orgId, ourSku: c.ourSku, step, date: c.date }
    // A cell that only held people (nothing planned, nothing counted) is empty once the crew is cleared.
    if (!assignees.length && !(c.plannedUnits ?? 0) && c.doneUnits == null) ops.push({ deleteOne: { filter } })
    else ops.push({ updateOne: { filter, update: { $set: { assignees, updatedBy: uid } } } })
  }
  if (ops.length) await PlanCell.bulkWrite(ops, { ordered: false })
  return { cells: ops.length }
}

/** People not in MFlow worth suggesting: named on the plan in the last 60 days, on a crew, team or the rhythm, and not removed in Setup. */
export async function knownGuests(orgId: string, today: string): Promise<string[]> {
  const since = shiftDate(today, -60)
  const guest = { $regex: `^${GUEST_PREFIX}` }
  const [cells, crews, tasks, teams, slots, settings] = await Promise.all([
    PlanCell.distinct('assignees', { orgId, date: { $gte: since }, assignees: guest }),
    PlanCrew.distinct('assignees', { orgId, date: { $gte: since }, assignees: guest }),
    PlanTask.distinct('assignees', { orgId, date: { $gte: since }, assignees: guest }),
    PlannerTeam.distinct('members', { orgId, members: guest }),
    RhythmSlot.distinct('assignees', { orgId, assignees: guest }),
    plannerSettings(orgId),
  ])
  const removed = new Set((settings as any)?.removedNames ?? [])
  return [...new Set([...cells, ...crews, ...tasks, ...teams, ...slots] as string[])]
    .filter(g => isGuest(g) && !removed.has(g))
    .sort((a, b) => guestName(a).localeCompare(guestName(b)))
}

export async function removedNames(orgId: string): Promise<string[]> {
  const s = await plannerSettings(orgId) as any
  return [...(s?.removedNames ?? [])].sort((a: string, b: string) => guestName(a).localeCompare(guestName(b)))
}

/** Off the suggestions (or back on). Every day that names them keeps the name. */
export async function setNameRemoved(orgId: string, name: string, removed: boolean) {
  await plannerSettings(orgId)
  await PlannerSettings.updateOne({ orgId }, removed ? { $addToSet: { removedNames: name } } : { $pull: { removedNames: name } })
}

const swap = (list: string[] | undefined, from: string, to: string) => [...new Set((list ?? []).map(x => (x === from ? to : x)))]

/**
 * Renames a person not in MFlow everywhere, past days included: plan cells (and their per-person shares), crews,
 * tasks, teams, the rhythm and family buyers. Renaming onto a name already in use merges the two.
 */
export async function renameGuest(orgId: string, from: string, toRaw: string): Promise<{ to: string; changed: number } | { error: 'not_found' | 'invalid_name' | 'name_is_employee' }> {
  const to = normalizeGuest(GUEST_PREFIX + toRaw)
  if (!to || guestName(to).length > 40) return { error: 'invalid_name' }
  if (to === from) return { to, changed: 0 }
  const workers = await enrolledWorkers(orgId)
  if (workers.some(w => w.userName.trim().toLowerCase() === guestName(to).toLowerCase())) return { error: 'name_is_employee' }

  let changed = 0
  const cells = await PlanCell.find({ orgId, $or: [{ assignees: from }, { 'shares.person': from }] }).select('assignees shares').lean() as any[]
  if (cells.length) {
    await PlanCell.bulkWrite(cells.map((c): any => {
      // Two shares for one person after the rename add up into one.
      const shares: any[] = []
      for (const s of c.shares ?? []) {
        const person = s.person === from ? to : s.person
        const same = shares.find(x => x.person === person)
        if (same) { same.plannedUnits += s.plannedUnits ?? 0; same.doneUnits = same.doneUnits == null && s.doneUnits == null ? null : (same.doneUnits ?? 0) + (s.doneUnits ?? 0) }
        else shares.push({ person, plannedUnits: s.plannedUnits ?? 0, doneUnits: s.doneUnits ?? null })
      }
      return { updateOne: { filter: { _id: c._id }, update: { $set: { assignees: swap(c.assignees, from, to), shares } } } }
    }), { ordered: false })
    changed += cells.length
  }
  const lists: [any, string][] = [[PlanCrew, 'assignees'], [PlanTask, 'assignees'], [RhythmSlot, 'assignees'], [PlannerTeam, 'members']]
  for (const [Model, field] of lists) {
    const docs = await Model.find({ orgId, [field]: from }).select(field).lean() as any[]
    if (!docs.length) continue
    await Model.bulkWrite(docs.map(d => ({ updateOne: { filter: { _id: d._id }, update: { $set: { [field]: swap(d[field], from, to) } } } })), { ordered: false })
    changed += docs.length
  }
  for (const k of ['raw', 'pack']) changed += (await PlannerFamily.updateMany({ orgId, [`buyers.${k}`]: from }, { $set: { [`buyers.${k}`]: to } })).modifiedCount ?? 0
  await PlannerSettings.updateOne({ orgId }, { $pull: { removedNames: { $in: [from, to] } } })
  if (!changed) return { error: 'not_found' }
  return { to, changed }
}
