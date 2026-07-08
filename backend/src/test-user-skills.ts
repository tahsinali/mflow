import { test } from 'vitest'
import assert from 'assert'
import { SKILLS, SKILL_TASK_TYPES, TASK_TYPE_SKILLS, validSkills, skillMatchesTask, requiredSkillFor } from './services/skills'
import { canDoTask } from './routes/tasks'

// Pack-cluster: sealing + cartoning skills retired (the Pack card is open to all packers). What remains
// is batch_coding, stickering, and the machine/manual fill split (machine_fill gates only the Machine
// option at completion, not visibility — so the fill skills carry no task mapping).
test('user skills: catalog, validation, mapping, affinity, gate', () => {
  // catalog — four packer specializations; sealing/cartoning (and older ones) gone.
  assert.equal(SKILLS.length, 4, 'four packer specializations')
  for (const s of ['batch_coding', 'stickering', 'manual_fill', 'machine_fill'])
    assert.ok((SKILLS as readonly string[]).includes(s), `${s} in catalog`)
  for (const gone of ['sealing', 'cartoning', 'milling', 'sieving'])
    assert.ok(!(SKILLS as readonly string[]).includes(gone), `${gone} retired`)

  // validation — empty allowed, unknown (incl. retired) rejected
  assert.equal(validSkills([]), true, 'empty skills valid')
  assert.equal(validSkills(['batch_coding', 'machine_fill']), true, 'known skills valid')
  assert.equal(validSkills(['batch_coding', 'sealing']), false, 'retired skill rejected')
  assert.equal(validSkills(['batch_coding', 'nope']), false, 'unknown rejected')
  assert.equal(validSkills('batch_coding'), false, 'non-array rejected')

  // skill → task mapping (affinity + visibility). Fill skills map to nothing (Pack card open to all).
  assert.deepEqual(SKILL_TASK_TYPES.stickering, ['packer_apply_labels'], 'stickering → apply labels')
  assert.ok(SKILL_TASK_TYPES.batch_coding.includes('packer_code_all_pouches'), 'batch_coding → code all')
  assert.deepEqual(SKILL_TASK_TYPES.manual_fill, [], 'manual_fill maps to no task')
  assert.deepEqual(SKILL_TASK_TYPES.machine_fill, [], 'machine_fill maps to no task')
  // inverse consistency
  for (const skill of SKILLS) for (const t of SKILL_TASK_TYPES[skill])
    assert.ok(TASK_TYPE_SKILLS[t].includes(skill), `inverse holds ${skill}->${t}`)

  // gate metadata — nothing is hard-gated by skill now.
  assert.equal(requiredSkillFor('packer_box_and_carton'), null, 'Pack card open to all packers')
  assert.equal(requiredSkillFor('packer_apply_labels'), null, 'stickering not gated')

  // affinity — batch_coding/stickering match their tasks; the Pack card matches no fill skill (open).
  assert.equal(skillMatchesTask(['stickering'], { taskType: 'packer_apply_labels' }), true, 'stickering ↔ apply labels')
  assert.equal(skillMatchesTask(['machine_fill'], { taskType: 'packer_box_and_carton' }), false, 'Pack card is not skill-mapped')
  assert.equal(skillMatchesTask([], { taskType: 'packer_apply_labels' }), false, 'no skills → no match')
  assert.equal(skillMatchesTask(['batch_coding'], { taskType: 'qm_grain_inspection' }), false, 'unmapped task → no match')

  // INVARIANT: skills never WIDEN access (canDoTask is role-only).
  assert.equal(canDoTask(['miller'], { roleRequired: 'packer', taskType: 'packer_box_and_carton' }), false,
    'skills never widen access — miller still cannot pack')
})
