import type { Stage } from '../workflows/flour'

// Date-only math anchored at UTC noon, so tz/DST never push a date across a day boundary.
function toUtcNoon(d: Date | string): Date {
  const s = typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10)
  return new Date(`${s}T12:00:00.000Z`)
}
function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}
function addDays(d: Date, n: number): Date {
  const x = new Date(d)
  x.setUTCDate(x.getUTCDate() + n)
  return x
}

export interface WorkingDayConfig {
  weeklyOffDays: number[] // 0=Sun … 6=Sat
  holidays: string[]      // ISO 'yyyy-mm-dd'
}

export function isWorkingDay(d: Date, cfg: WorkingDayConfig): boolean {
  return !cfg.weeklyOffDays.includes(d.getUTCDay()) && !cfg.holidays.includes(isoDate(d))
}

// Step back `n` working days from the dispatch date. Offset 0 returns the dispatch date itself.
export function subtractWorkingDays(dispatch: Date | string, n: number, cfg: WorkingDayConfig): Date {
  let d = toUtcNoon(dispatch)
  let remaining = n
  while (remaining > 0) {
    d = addDays(d, -1)
    if (isWorkingDay(d, cfg)) remaining--
  }
  return d
}

export interface SchedulingSettings {
  leadTimeOffsetDays: Partial<Record<Stage, number>>
  weeklyOffDays: number[]
  holidays: string[]
}

// Per-stage due dates working backward from dispatch; clamp any past date to today (rush).
export function computeStageDueDates(
  dispatch: Date | string,
  settings: SchedulingSettings,
  today: Date | string,
): { dueByStage: Record<Stage, Date>; rushClamped: boolean } {
  const cfg: WorkingDayConfig = { weeklyOffDays: settings.weeklyOffDays, holidays: settings.holidays }
  const todayNoon = toUtcNoon(today)
  const stages: Stage[] = ['milling', 'sieving', 'packing', 'dispatch', 'inbound']
  const dueByStage = {} as Record<Stage, Date>
  let rushClamped = false
  for (const stage of stages) {
    const raw = subtractWorkingDays(dispatch, settings.leadTimeOffsetDays[stage] ?? 0, cfg)
    if (raw.getTime() < todayNoon.getTime()) {
      rushClamped = true
      dueByStage[stage] = todayNoon
    } else {
      dueByStage[stage] = raw
    }
  }
  return { dueByStage, rushClamped }
}
