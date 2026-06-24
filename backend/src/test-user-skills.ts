import { test } from 'vitest'
import assert from 'assert'
import { SKILLS, SKILL_TASK_TYPES, TASK_TYPE_SKILLS, validSkills, skillMatchesTask, requiredSkillFor } from './services/skills'
import { canDoTask } from './routes/tasks'

// WS-6 21b: skills are the 6 real packer specializations. Affinity for most; sealing/cartoning gate.
test('user skills: catalog, validation, mapping, affinity, gate', () => {
  // catalog — the 6 packer specializations; retired ones gone
  assert.equal(SKILLS.length, 6, 'six packer specializations')
  for (const s of ['batch_coding', 'stickering', 'manual_fill', 'machine_fill', 'sealing', 'cartoning'])
    assert.ok((SKILLS as readonly string[]).includes(s), `${s} in catalog`)
  for (const gone of ['milling', 'sieving', 'filling', 'cleaning'])
    assert.ok(!(SKILLS as readonly string[]).includes(gone), `${gone} retired`)

  // validation — empty allowed, unknown rejected
  assert.equal(validSkills([]), true, 'empty skills valid')
  assert.equal(validSkills(['batch_coding', 'sealing']), true, 'known skills valid')
  assert.equal(validSkills(['batch_coding', 'nope']), false, 'unknown rejected')
  assert.equal(validSkills('batch_coding'), false, 'non-array rejected')

  // skill → task mapping
  assert.deepEqual(SKILL_TASK_TYPES.stickering, ['packer_apply_labels'], 'stickering → apply labels')
  assert.ok(SKILL_TASK_TYPES.batch_coding.includes('packer_code_all_pouches'), 'batch_coding → code all')
  assert.deepEqual(SKILL_TASK_TYPES.sealing, ['packer_seal_pouches'])
  assert.deepEqual(SKILL_TASK_TYPES.cartoning, ['packer_box_and_carton'])
  // inverse consistency
  for (const skill of SKILLS) for (const t of SKILL_TASK_TYPES[skill])
    assert.ok(TASK_TYPE_SKILLS[t].includes(skill), `inverse holds ${skill}->${t}`)

  // gate metadata — sealing/cartoning are gated, the rest are not
  assert.equal(requiredSkillFor('packer_seal_pouches'), 'sealing')
  assert.equal(requiredSkillFor('packer_box_and_carton'), 'cartoning')
  assert.equal(requiredSkillFor('packer_fill_pouches'), null, 'fill is not gated')
  assert.equal(requiredSkillFor('packer_apply_labels'), null, 'stickering is not gated')

  // affinity — fill is one taskType split by method
  assert.equal(skillMatchesTask(['machine_fill'], { taskType: 'packer_fill_pouches', fillMethod: 'machine' }), true, 'machine skill ↔ machine fill')
  assert.equal(skillMatchesTask(['manual_fill'], { taskType: 'packer_fill_pouches', fillMethod: 'machine' }), false, 'manual skill ✗ machine fill')
  assert.equal(skillMatchesTask(['manual_fill'], { taskType: 'packer_fill_pouches' }), true, 'unset method defaults manual')
  assert.equal(skillMatchesTask(['machine_fill'], { taskType: 'packer_fill_pouches' }), false, 'machine skill ✗ default-manual fill')
  assert.equal(skillMatchesTask(['stickering'], { taskType: 'packer_apply_labels' }), true, 'stickering ↔ apply labels')
  assert.equal(skillMatchesTask([], { taskType: 'packer_apply_labels' }), false, 'no skills → no match')
  assert.equal(skillMatchesTask(['sealing'], { taskType: 'qm_grain_inspection' }), false, 'unmapped task → no match')

  // INVARIANT: skills never WIDEN access (canDoTask role-only here; gating added in the start path, T4)
  assert.equal(canDoTask(['miller'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), false,
    'skills never widen access — miller still cannot fill')
})
