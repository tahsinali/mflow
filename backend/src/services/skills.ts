// Operator skills — within-role specialization, PACKER-ONLY (milling/sieving have no spread). Skills
// boost a worker's task ordering in /tasks/my (affinity) and, for the two lifting steps below, gate
// access. Many-to-many per user, assigned on the Users & Roles admin page.
export const SKILLS = [
  'batch_coding', 'stickering', 'manual_fill', 'machine_fill', 'sealing', 'cartoning',
] as const

export type Skill = (typeof SKILLS)[number]

// skill → the task types it makes a worker a good fit for. Manual/machine fill share the single
// packer_fill_pouches task type — they're disambiguated by the task's fillMethod (see skillMatchesTask).
export const SKILL_TASK_TYPES: Record<Skill, string[]> = {
  batch_coding: ['packer_print_sample_pouches', 'packer_upload_sample_photo', 'packer_code_all_pouches'],
  stickering: ['packer_apply_labels'],
  manual_fill: ['packer_fill_pouches'],
  machine_fill: ['packer_fill_pouches'],
  sealing: ['packer_seal_pouches'],
  cartoning: ['packer_box_and_carton'],
}

// HARD-GATE task types: only a worker who HAS the skill (in addition to the packer role) may start
// them. These are the lifting steps (capability/safety), so they restrict access — unlike the other
// skills which are affinity-only. The lifting restriction is modelled purely as the skill, never gender.
export const GATE_SKILLS: Record<string, Skill> = {
  packer_seal_pouches: 'sealing',
  packer_box_and_carton: 'cartoning',
}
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
  if (task.taskType === 'packer_fill_pouches') {
    return task.fillMethod === 'machine' ? skills.includes('machine_fill') : skills.includes('manual_fill')
  }
  const matching = TASK_TYPE_SKILLS[task.taskType]
  return !!matching && matching.some(s => skills.includes(s))
}
