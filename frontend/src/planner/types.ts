// Mirrors backend/src/services/plannerBoard.ts response shapes. Keep in step.
export const STEPS = ['grinding', 'mixing', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'] as const
export type Step = typeof STEPS[number]
export const OPTIONAL_STEPS: Step[] = ['grinding', 'mixing', 'batch_coding', 'stickering']
export const STEP_LABEL: Record<Step, string> = {
  grinding: 'Grinding', mixing: 'Mixing', batch_coding: 'Batch-coding', stickering: 'Stickering',
  filling_casing: 'Filling/Casing', dispatch: 'Dispatch',
}

export interface Cell { date: string; plannedUnits: number; doneUnits: number | null; assignees: string[] }
export interface StepRow { step: Step; on: boolean; short: boolean; behindUnits: number; missingActuals: number; cells: Cell[] }
export interface SoChip { key: string; brand: string; soCode: string; units: number; target: string | null; missed: boolean }
export interface PlannerRow {
  ourSku: string; displayName: string; inCatalog: boolean; packSizeGrams: number | null
  requiredUnits: number; requiredKg: number | null; sos: SoChip[]; steps: StepRow[]
  shortSteps: Step[]; firstTarget: string | null; lastTarget: string | null; behind: boolean
}
export interface Person { userId: string; name: string }
export interface PlannerResponse { today: string; start: string; dates: string[]; people: Person[]; guests: string[]; products: PlannerRow[]; lastWeekHasPlan: boolean }
export interface DayTask { ourSku: string; displayName: string; step: Step; plannedUnits: number; with: string[] }
export interface DaySheetPerson { userId: string; name: string; guest: boolean; tasks: DayTask[] }
export interface CopyWeekResult { applied: number; skipped: { index: number; error: string }[]; kept: number; past: number; notInPlan: number }
