import { describe, expect, test } from 'vitest'
import { bySection, closeSpellings, exactName, nameOptions, newGuestId, shareNote, suggest } from './crew'
import type { DayTask } from './types'

const options = nameOptions(
  [{ userId: 'u1', name: 'Asha Devi' }, { userId: 'u2', name: 'Bina' }, { userId: 'u3', name: 'Ravi Kumar' }],
  ['name:Ravee', 'name:Sunil (contract)', 'not-a-guest'],
)

describe('Who row names', () => {
  test('employees come first, then people not in MFlow', () => {
    expect(options.map(o => o.id)).toEqual(['u1', 'u2', 'u3', 'name:Ravee', 'name:Sunil (contract)'])
  })
  test('suggestions: names starting with the text, then any word starting with it; taken names left out', () => {
    expect(suggest('ra', options, []).map(o => o.id)).toEqual(['u3', 'name:Ravee'])
    expect(suggest('kum', options, []).map(o => o.id)).toEqual(['u3'])
    expect(suggest('ra', options, ['u3']).map(o => o.id)).toEqual(['name:Ravee'])
    expect(suggest('', options, ['u1'], 2).map(o => o.id)).toEqual(['u2', 'u3'])
  })
  test('an exact name ignores case and extra spaces', () => {
    expect(exactName('  bina ', options)?.id).toBe('u2')
    expect(exactName('Bin', options)).toBeUndefined()
  })
  test('close spellings catch a typo, closest first', () => {
    expect(closeSpellings('Ravii', options).map(o => o.id)).toEqual(['u3', 'name:Ravee'])   // Ravi is 1 off, Ravee 2
    expect(closeSpellings('Bena', options).map(o => o.id)).toEqual(['u2'])
    expect(closeSpellings('Zzzz', options)).toEqual([])
  })
  test('a new name is tidied and capped', () => {
    expect(newGuestId('  Gopal   K ')).toBe('name:Gopal K')
    expect(newGuestId('   ')).toBeNull()
    expect(newGuestId('x'.repeat(50))).toBe(`name:${'x'.repeat(40)}`)
  })
})

describe('worker views', () => {
  const line = (over: Partial<DayTask>): DayTask => ({ ourSku: 'A', displayName: 'Atta', step: 'filling_casing', date: '2026-11-10', plannedUnits: 611, doneUnits: null, hours: 2, with: [], section: 'hand', share: 306, ...over })
  test('lines group by section in order, each with its crew; lines with no section stay on their own', () => {
    const g = bySection([line({ section: 'ffs', share: null }), line({ ourSku: 'B', section: 'hand' }), line({ ourSku: 'C', section: 'hand' }), line({ step: 'dispatch', section: null })],
      [{ section: 'hand', people: ['Asha', 'Bina'] }])
    expect(g.map(x => [x.name, x.people, x.tasks.length])).toEqual([['Filling, FFS machine', [], 1], ['Filling, by hand', ['Asha', 'Bina'], 2], [null, [], 1]])
  })
  test('a share reads as about this many yours, with the crew total; none without a share', () => {
    expect(shareNote(line({ share: 1306, plannedUnits: 2611 }))).toBe('about 1,306 yours · crew total 2,611')
    expect(shareNote(line({ share: null }))).toBeNull()
  })
})
