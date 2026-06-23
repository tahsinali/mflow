import { test } from 'vitest'
import assert from 'assert'
import { SKILLS, SKILL_TASK_TYPES, TASK_TYPE_SKILLS, validSkills, skillMatchesTask } from './services/skills'
import { canDoTask } from './routes/tasks'

// WS-6 21a: skills are within-role affinity, many-to-many, validated like roles but OPTIONAL.
test('user skills: catalog, validation, mapping, inverse, affinity', () => {
  assert.equal(SKILLS.length, 7, 'seven skills incl. cleaning')
  assert.ok((SKILLS as readonly string[]).includes('cleaning'), 'cleaning is a skill now (no task yet)')

  // validation — empty allowed (a worker may have no skills), unknown rejected
  assert.equal(validSkills([]), true, 'empty skills valid')
  assert.equal(validSkills(['milling', 'filling']), true, 'known skills valid')
  assert.equal(validSkills(['milling', 'nope']), false, 'unknown skill rejected')
  assert.equal(validSkills('milling'), false, 'non-array rejected')
  assert.equal(validSkills([1, 2]), false, 'non-string entries rejected')

  // mapping + inverse are consistent
  assert.deepEqual(SKILL_TASK_TYPES.milling, ['miller_milling'], 'milling → host task')
  assert.deepEqual(SKILL_TASK_TYPES.cleaning, [], 'cleaning maps to nothing yet')
  assert.deepEqual(TASK_TYPE_SKILLS['packer_fill_pouches'], ['filling'], 'fill ← filling')
  assert.deepEqual(TASK_TYPE_SKILLS['packer_code_all_pouches'], ['batch_coding'], 'mass coding ← batch_coding')
  for (const skill of SKILLS) for (const t of SKILL_TASK_TYPES[skill])
    assert.ok(TASK_TYPE_SKILLS[t].includes(skill), `inverse holds for ${skill}->${t}`)

  // affinity helper
  assert.equal(skillMatchesTask(['milling'], 'miller_milling'), true, 'miller skill matches milling')
  assert.equal(skillMatchesTask(['filling'], 'miller_milling'), false, 'filling does not match milling')
  assert.equal(skillMatchesTask([], 'miller_milling'), false, 'no skills → no match')
  assert.equal(skillMatchesTask(['milling'], 'qm_grain_inspection'), false, 'unmapped task → no match')

  // CRITICAL: skills must NOT change role gating. canDoTask is role-only; a maximally-skilled
  // worker without the role still cannot do the task.
  assert.equal(canDoTask(['miller'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), false,
    'skills never widen access — miller still cannot fill')
})
