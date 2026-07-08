// Operator skills — within-role specialization, PACKER-ONLY (milling/sieving have no spread). Skills
// boost a worker's task ordering in /tasks/my (affinity) and, for the two lifting steps below, gate
// access. Many-to-many per user, assigned on the Users & Roles admin page.
// sealing + cartoning skills were retired with the 3-step Pack card: it shows to ALL packers, so it's
// no longer skill-gated. What remains is the machine-vs-manual fill split (machine_fill gates ticking
// the Machine option on the fill step) plus batch-coding and stickering affinity.
export const SKILLS = [
  'batch_coding', 'stickering', 'manual_fill', 'machine_fill',
] as const

export type Skill = (typeof SKILLS)[number]

// skill → the task types it makes a worker a good fit for. This ALSO drives the visibility gate (a
// packer only sees task types they're skilled for), so the Pack card is deliberately NOT listed — it's
// open to all packers. The fill skills carry no task mapping; machine_fill is a standalone capability
// checked only when the packer ticks Machine on the fill step (see the /complete route).
export const SKILL_TASK_TYPES: Record<Skill, string[]> = {
  batch_coding: ['packer_print_sample_pouches', 'packer_code_all_pouches'],
  stickering: ['packer_apply_labels'],
  manual_fill: [],
  machine_fill: [],
}

// No task type is hard-gated by skill anymore (the Pack card is open to all packers). The machine-fill
// capability check happens at completion when the packer ticks Machine — see the /complete route.
export const GATE_SKILLS: Record<string, Skill> = {}
export const requiredSkillFor = (taskType: string): Skill | null => GATE_SKILLS[taskType] ?? null

// taskType → skills that match it (inverse of SKILL_TASK_TYPES), for affinity lookups.
export const TASK_TYPE_SKILLS: Record<string, Skill[]> = (() => {
  const m: Record<string, Skill[]> = {}
  for (const skill of SKILLS) for (const t of SKILL_TASK_TYPES[skill]) (m[t] ??= []).push(skill)
  return m
})()

// Validation for the admin route: skills are OPTIONAL (a worker may have none). Empty array valid;
// every entry must be a known skill.
export const validSkills = (skills: unknown): skills is Skill[] =>
  Array.isArray(skills) && skills.every(s => typeof s === 'string' && (SKILLS as readonly string[]).includes(s))

// Affinity test used by My Tasks ordering: does this worker's skill set match this task? Fill is one
// task type split by method — machine_fill matches a machine fill, manual_fill matches a manual fill
// (default manual when the method is unset, e.g. legacy/unconfigured jobs).
export const skillMatchesTask = (
  skills: string[] | undefined,
  task: { taskType: string; fillMethod?: 'machine' | 'manual' | null },
): boolean => {
  if (!skills?.length) return false
  // The Pack card's fill method is chosen at runtime, so either fill skill makes a packer a good fit.
  const matching = TASK_TYPE_SKILLS[task.taskType]
  return !!matching && matching.some(s => skills.includes(s))
}
