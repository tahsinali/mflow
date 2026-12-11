// Mirrors backend/src/services/plannerBoard.ts response shapes. Keep in step.
// Work order: pouch prep first, then grinding / mixing / making, then filling (backend plannerMath STEPS).
export const STEPS = ['stickering', 'batch_coding', 'grinding', 'mixing', 'making', 'filling_casing', 'dispatch'] as const
export type Step = typeof STEPS[number]
export const OPTIONAL_STEPS: Step[] = ['stickering', 'batch_coding', 'grinding', 'mixing', 'making']
export const STEP_LABEL: Record<Step, string> = {
  grinding: 'Grinding', mixing: 'Mixing', making: 'Making', batch_coding: 'Batch-coding', stickering: 'Stickering',
  filling_casing: 'Filling/Casing', dispatch: 'Dispatch',
}

// hours: per person for hand work, machine hours for a machine fill (server-computed; absent on a cell edited
// locally until the reload lands). fromRhythm: written by Fill from rhythm and not edited since.
export interface Cell {
  date: string; plannedUnits: number; doneUnits: number | null; assignees: string[]
  hours?: number; machine?: 'ffs' | 'small' | null; machineUnits?: number; handUnits?: number; fromRhythm?: boolean
  shipped?: boolean    // a Dispatch actual from recorded dispatches (challans), not a typed count
  movedFrom?: { date: string; units: number }[]   // plan days whose dispatch went out on this day instead (saved plan still on them)
  bySystem?: boolean   // made by the app (Fill from rhythm, or prep before a new dispatch) and not edited by hand since
  // Split by person (two people on the same hand work): each one's own target and count; the cell holds their sums.
  shares?: Share[]
}
export interface Share { person: string; plannedUnits: number; doneUnits: number | null }
export interface StepRow { step: Step; on: boolean; short: boolean; behindUnits: number; missingActuals: number; cells: Cell[] }
// shipped: on a past (closed) order, the units dispatched against it — its fill colours the flag.
export interface SoChip { key: string; brand: string; soCode: string; poNumbers: string[]; units: number; target: string | null; missed: boolean; shipped?: number; atRisk?: boolean; movedFrom?: string | null; closedShort?: boolean; expired?: boolean }
export interface PlannerRow {
  ourSku: string; displayName: string; inCatalog: boolean; packSizeGrams: number | null
  requiredUnits: number; requiredKg: number | null; sos: SoChip[]; steps: StepRow[]
  closedSos?: SoChip[]   // past their date in this window: shown greyed as "closed", never planned
  shortSteps: Step[]; firstTarget: string | null; lastTarget: string | null; behind: boolean
  familyId: string | null; onRolls: boolean
}
export interface Person { userId: string; name: string }
export type Filling = 'hand' | 'ffs' | 'small'
export interface FamilyLite { id: string; name: string; teamId: string | null; filling: Filling; steps: Step[]; buyers: { raw: string | null; pack: string | null } }
export interface Team { id: string; name: string; members: string[]; hours: number[]; buffer: { weekday: number; hours: number } | null; sort: number }
export interface PlanTask { id: string; date: string; kind: 'routine' | 'order'; task: string; assignees: string[]; hours: number; familyId: string | null; material: 'raw' | 'pack' | null; neededBy: string | null; forStart: string | null; units?: number | null; doneUnits?: number | null; fromRhythm: boolean; bySystem?: boolean; done: boolean }
export interface PersonHours { id: string; hours: number[]; cap: number[]; teamId: string | null }
export interface PrepShort { ourSku: string; displayName: string; familyId: string | null; step: Step; units: number; by: string }
export interface Short { ourSku: string; displayName: string; familyId: string | null; target: string; units: number; brand: string; poNumbers: string[] }
export interface PlannerResponse {
  today: string; start: string; dates: string[]; people: Person[]; guests: string[]; products: PlannerRow[]; lastWeekHasPlan: boolean
  workdayHours?: number   // the Work tab's hours row turns orange above this (optional: older backend)
  others?: PlannerRow[]   // catalog products with no order and no work this week: offered in Add for a person only (optional: older backend)
  families: FamilyLite[]; teams: Team[]; buffers: { teamId: string; weekday: number; hours: number }[]; hasRhythm: boolean
  rhythmWork?: { weekday: number; familyId: string; step: Step; packSizes?: number[] }[]   // optional: absent from a backend deployed before it
  hours: { people: PersonHours[]; ffs: { hours: number[]; runs: number[]; changeovers: number[] }; small: { hours: number[]; units: number[]; dailyMax: number } }
  tasks: PlanTask[]; short: Short[]; prepShort: PrepShort[]
}
export interface FillResult { days: number; cells: number; tasks: number; kept: number; overflow: { familyId: string; ourSku: string; displayName: string; step: Step; units: number; by: string; brand: string | null; poNumbers: string[] }[] }
// section: the Work tab section. share: hand work by a crew, this person's even share of the crew's count (display only,
// never stored); null on a machine, a split line or a crew of one. Both missing from an older backend.
export interface DayTask { ourSku: string; displayName: string; step: Step; date: string; plannedUnits: number; doneUnits: number | null; hours: number; with: string[]; section?: string | null; share?: number | null }
export interface DayCrew { section: string; people: string[] }
export interface DayOtherTask { id: string; kind: 'routine' | 'order'; task: string; units?: number | null; doneUnits?: number | null; hours: number; neededBy: string | null; done: boolean; with: string[] }
export interface DaySheetPerson { userId: string; name: string; guest: boolean; tasks: DayTask[]; other: DayOtherTask[]; crews?: DayCrew[] }

// ---- Rhythm & setup page (backend routes/plannerSetup.ts) ----------------------------------------------
export interface FamilyRates { stickering: number; batch_coding: number; grinding: number; mixing: number; making: number; hand_filling: number }
// fillAhead: fill only orders due within N days of the fill day (1 = today + tomorrow); null = any open order.
export interface Family extends FamilyLite { rates: FamilyRates; sort: number; fillAhead?: number | null }
export interface RateRow { packSizeGrams: number; roll?: number; pouch?: number; rate?: number }
export interface PlannerSettings {
  ffs: { rates: RateRow[]; changeoverHours: number }
  small: { rates: RateRow[]; dailyMax: number }
  buffer: { teamId: string | null; weekday: number; hours: number }
  workdayHours?: number
}
export type SlotHow = 'hand' | 'ffs' | 'small'
// packSizes (filling only): grams this slot runs, in running order; empty = any size.
export interface RhythmSlot { id: string; weekday: number; kind: 'work' | 'routine'; familyId: string | null; step: Step | null; how: SlotHow; task: string | null; assignees: string[]; hours: number; packSizes: number[] }
export interface SetupProduct { ourSku: string; displayName: string; familyId: string | null; onRolls: boolean; packSizeGrams: number | null
  // Per client: packed from film (rolls, auto) or pre-made pouches (semi) on the FFS — SKU Catalog's 'Packed from rolls'.
  packing: { clientGstin: string; client: string; onRolls: boolean }[] }
export interface SetupResponse { families: Family[]; teams: Team[]; settings: PlannerSettings; rhythm: RhythmSlot[]; products: SetupProduct[]; people: Person[]; guests: string[]; hr: Record<string, { dailyHours: number; weeklyOffDay: number | null }> }
export const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export const FILLING_LABEL: Record<Filling, string> = { hand: 'By hand', ffs: 'FFS machine', small: 'Small machine' }

// ---- Progress (backend services/plannerProgress.ts) ---------------------------------------------------
export type OrderStatus = 'ready' | 'unknown' | 'on_track' | 'short'
export interface ProgressProduct { ourSku: string; displayName: string; familyId: string | null; planned: number; packed: number; notCounted: number; plannedLater?: number; dispatchPlanned?: number; dispatched: { brand: string; units: number }[] }
export type RunState = 'late' | 'expired' | 'closed_short' | 'short' | 'unknown' | 'on_track' | 'ready' | 'dispatched'
export interface RunItem { ourSku: string; displayName: string; familyId?: string | null; ordered: number; dispatched: number; toPack: number; short: number; status: OrderStatus | null; grned?: number | null
  orderedValue?: number; unpriced?: number   // ₹ at PO line prices (ex-GST) / units with no price — plant manager only
}
export interface ProgressRun { key: string; channel: string; clientGstin?: string; poNumbers: string[]; due: string; poStatus: string; state: RunState; closeNote?: string | null; ordered: number; dispatched: number; short: number; missing: string[]; items: RunItem[]; grned?: number | null }
export interface ProgressOrder { key: string; due: string; remaining: number; dispatched: number; packed: number; toPack: number; plannedAhead: number; status: OrderStatus; short: number; missing: string[]; ourSku: string; displayName: string; brand: string; poNumbers: string[] }
export interface ProgressResponse { from: string; to: string; today: string; lines: { total: number; counted: number }; products: ProgressProduct[]; orders: ProgressOrder[]; runs?: ProgressRun[]; canClose?: boolean }
