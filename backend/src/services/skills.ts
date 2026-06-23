// Operator skills — within-role specialization. AFFINITY ONLY: skills boost a worker's task
// ordering in /tasks/my (a skilled worker sees matching cards first), they NEVER gate task access
// (canDoTask stays role-only). Many-to-many per user, assigned on the Users & Roles admin page.
export const SKILLS = [
  'milling', 'sieving', 'batch_coding', 'filling', 'sealing', 'cartoning', 'cleaning',
] as const

export type Skill = (typeof SKILLS)[number]

// skill → the task types it makes a worker a good fit for. `cleaning` has no task yet (the cleaning
// checklist is a future item, #22) — assigning the skill now lets us route cleaning work the moment
// it lands, without re-tagging everyone.
export const SKILL_TASK_TYPES: Record<Skill, string[]> = {
  milling: ['miller_milling'],
  sieving: [
    'siever_sieve_setup', 'siever_confirm_mesh_fitted', 'siever_clean_sieve_pre_run',
    'siever_sieve_run', 'siever_log_choker', 'siever_clean_sieve_post_run',
  ],
  batch_coding: ['packer_print_sample_pouches', 'packer_upload_sample_photo', 'packer_code_all_pouches'],
  filling: ['packer_fill_pouches'],
  sealing: ['packer_seal_pouches'],
  cartoning: ['packer_box_and_carton'],
  cleaning: [],
}

// taskType → skills that match it (inverse of SKILL_TASK_TYPES), for affinity lookups in ordering.
export const TASK_TYPE_SKILLS: Record<string, Skill[]> = (() => {
  const m: Record<string, Skill[]> = {}
  for (const skill of SKILLS) for (const t of SKILL_TASK_TYPES[skill]) (m[t] ??= []).push(skill)
  return m
})()

// Validation for the admin route: skills are OPTIONAL (a worker may have none), unlike roles.
// Empty array is valid; every entry must be a known skill.
export const validSkills = (skills: unknown): skills is Skill[] =>
  Array.isArray(skills) && skills.every(s => typeof s === 'string' && (SKILLS as readonly string[]).includes(s))

// Affinity test used by My Tasks ordering: does this worker's skill set match this task type?
export const skillMatchesTask = (skills: string[] | undefined, taskType: string): boolean => {
  const matching = TASK_TYPE_SKILLS[taskType]
  if (!matching || !skills?.length) return false
  return matching.some(s => skills.includes(s))
}
