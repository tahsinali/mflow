import PlannerFamily from '../models/PlannerFamily'
import PlannerSettings from '../models/PlannerSettings'
import PlannerTeam from '../models/PlannerTeam'

// The Task Planner's set-once configuration: teams, families, machines + buffer. Read together because the
// board, the engine and the rhythm page all need the whole picture.

export interface FamilyCfg {
  id: string; name: string; teamId: string | null; steps: string[]; filling: 'hand' | 'ffs' | 'small'
  rates: { stickering: number; batch_coding: number; grinding: number; mixing: number; hand_filling: number }
  buyers: { raw: string | null; pack: string | null }; sort: number
}
export interface TeamCfg { id: string; name: string; members: string[]; hours: number[]; sort: number }
export interface RateRow { packSizeGrams: number; roll?: number; pouch?: number; rate?: number }
export interface SettingsCfg {
  ffs: { rates: RateRow[]; changeoverHours: number }
  small: { rates: RateRow[]; dailyMax: number }
  buffer: { teamId: string | null; weekday: number; hours: number }
}
export interface PlannerConfig { families: FamilyCfg[]; teams: TeamCfg[]; settings: SettingsCfg }

export const familyDto = (f: any): FamilyCfg => ({
  id: String(f._id), name: f.name, teamId: f.teamId ?? null, steps: f.steps ?? [], filling: f.filling ?? 'hand',
  rates: { stickering: f.rates?.stickering ?? 500, batch_coding: f.rates?.batch_coding ?? 800, grinding: f.rates?.grinding ?? 200, mixing: f.rates?.mixing ?? 200, hand_filling: f.rates?.hand_filling ?? 120 },
  buyers: { raw: f.buyers?.raw ?? null, pack: f.buyers?.pack ?? null }, sort: f.sort ?? 0,
})
export const teamDto = (t: any): TeamCfg => ({ id: String(t._id), name: t.name, members: t.members ?? [], hours: t.hours ?? [0, 8, 8, 8, 8, 8, 8], sort: t.sort ?? 0 })
const rateRows = (rs: any[] | undefined): RateRow[] => (rs ?? []).map(r => ({ packSizeGrams: r.packSizeGrams, roll: r.roll ?? undefined, pouch: r.pouch ?? undefined, rate: r.rate ?? undefined }))
export const settingsDto = (s: any): SettingsCfg => ({
  ffs: { rates: rateRows(s.ffs?.rates), changeoverHours: s.ffs?.changeoverHours ?? 0.5 },
  small: { rates: rateRows(s.small?.rates), dailyMax: s.small?.dailyMax ?? 1500 },
  buffer: { teamId: s.buffer?.teamId ?? null, weekday: s.buffer?.weekday ?? 2, hours: s.buffer?.hours ?? 4 },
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
  return { families: families.map(familyDto), teams: teams.map(teamDto), settings: settingsDto(settings) }
}
