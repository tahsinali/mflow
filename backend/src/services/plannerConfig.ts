import PlannerFamily from '../models/PlannerFamily'
import PlannerSettings from '../models/PlannerSettings'
import PlannerTeam from '../models/PlannerTeam'
import { effectiveWageRows } from './attendanceCalendar'

// The Task Planner's set-once configuration: teams, families, machines + buffer. Read together because the
// board, the engine and the rhythm page all need the whole picture.

export interface FamilyCfg {
  id: string; name: string; teamId: string | null; steps: string[]; filling: 'hand' | 'ffs' | 'small'
  rates: { stickering: number; batch_coding: number; grinding: number; mixing: number; making: number; hand_filling: number }
  buyers: { raw: string | null; pack: string | null }; sort: number
  fillAhead?: number | null   // fill only orders due within N days of the fill day; null = any
}
export interface TeamCfg { id: string; name: string; members: string[]; hours: number[]; buffer: { weekday: number; hours: number } | null; sort: number }
export interface RateRow { packSizeGrams: number; roll?: number; pouch?: number; rate?: number }
export interface SettingsCfg {
  ffs: { rates: RateRow[]; changeoverHours: number }
  small: { rates: RateRow[]; dailyMax: number }
  buffer: { teamId: string | null; weekday: number; hours: number }
  workdayHours: number
}
export interface PlannerConfig { families: FamilyCfg[]; teams: TeamCfg[]; settings: SettingsCfg }

export const familyDto = (f: any): FamilyCfg => ({
  id: String(f._id), name: f.name, teamId: f.teamId ?? null, steps: f.steps ?? [], filling: f.filling ?? 'hand',
  rates: { stickering: f.rates?.stickering ?? 500, batch_coding: f.rates?.batch_coding ?? 800, grinding: f.rates?.grinding ?? 200, mixing: f.rates?.mixing ?? 200, making: f.rates?.making ?? 20, hand_filling: f.rates?.hand_filling ?? 120 },
  buyers: { raw: f.buyers?.raw ?? null, pack: f.buyers?.pack ?? null }, sort: f.sort ?? 0, fillAhead: f.fillAhead ?? null,
})
export const teamDto = (t: any): TeamCfg => ({ id: String(t._id), name: t.name, members: t.members ?? [], hours: t.hours ?? [0, 8, 8, 8, 8, 8, 8],
  buffer: t.buffer?.weekday != null && t.buffer?.hours > 0 ? { weekday: t.buffer.weekday, hours: t.buffer.hours } : null, sort: t.sort ?? 0 })
const rateRows = (rs: any[] | undefined): RateRow[] => (rs ?? []).map(r => ({ packSizeGrams: r.packSizeGrams, roll: r.roll ?? undefined, pouch: r.pouch ?? undefined, rate: r.rate ?? undefined }))
export const settingsDto = (s: any): SettingsCfg => ({
  ffs: { rates: rateRows(s.ffs?.rates), changeoverHours: s.ffs?.changeoverHours ?? 0.5 },
  small: { rates: rateRows(s.small?.rates), dailyMax: s.small?.dailyMax ?? 1500 },
  buffer: { teamId: s.buffer?.teamId ?? null, weekday: s.buffer?.weekday ?? 2, hours: s.buffer?.hours ?? 4 },
  workdayHours: s.workdayHours ?? 8,
})

/** The org's settings row, created with defaults the first time it is read. */
export async function plannerSettings(orgId: string) {
  return PlannerSettings.findOneAndUpdate({ orgId }, { $setOnInsert: { orgId } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean()
}

export async function loadPlannerConfig(orgId: string): Promise<PlannerConfig> {
  const [families, teams, settings] = await Promise.all([
    PlannerFamily.find({ orgId }).sort({ sort: 1, name: 1 }).lean(),
    PlannerTeam.find({ orgId }).sort({ sort: 1, name: 1 }).lean(),
    plannerSettings(orgId),
  ])
  const cfg = { families: families.map(familyDto), teams: teams.map(teamDto), settings: settingsDto(settings) }
  // The buffer used to be one org setting (one team). Until a team is saved with its own, that team keeps it.
  const legacy = cfg.settings.buffer
  for (const t of cfg.teams) if (legacy.teamId === t.id && !t.buffer && legacy.hours > 0) t.buffer = { weekday: legacy.weekday, hours: legacy.hours }
  return cfg
}

// ---- working hours from HR (Tahsin 2026-10-16: "different people work for different hours") ----------------
// An employee's day in the planner = their own WorkerWage shift length (dailyHours) on a working day, 0 on
// their own weekly off day or outside their employment — the same per-worker rows payroll and attendance
// use (effective-dated by month). People not in MFlow (and employees with no wage row) fall back to their
// team's hours for that weekday, else 8.
export interface HrHours { dailyHours: number; weeklyOffDay: number | null }
export async function hrHours(orgId: string, dates: string[]): Promise<Map<string, Map<string, HrHours>>> {
  const months = [...new Set(dates.map(d => d.slice(0, 7)))]
  const byMonth = new Map<string, Map<string, HrHours>>()
  await Promise.all(months.map(async m => {
    const rows = await effectiveWageRows(orgId, m)
    byMonth.set(m, new Map(rows.filter(r => r.userId).map(r => [String(r.userId), { dailyHours: r.dailyHours ?? 8, weeklyOffDay: r.weeklyOffDay ?? null }])))
  }))
  return byMonth
}
/** A person's hours on a date: HR for employees, else their team's weekday hours, else 8. */
export function capOn(person: string, date: string, hr: Map<string, Map<string, HrHours>>, teams: TeamCfg[], employed?: (u: string, d: string) => boolean): number {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay()
  const h = hr.get(date.slice(0, 7))?.get(person)
  if (h) {
    if (employed && !employed(person, date)) return 0
    return h.weeklyOffDay === weekday ? 0 : h.dailyHours
  }
  const t = teams.find(x => x.members.includes(person))
  return t ? t.hours[weekday] ?? 0 : 8
}
