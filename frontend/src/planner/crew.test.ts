import { describe, expect, test } from 'vitest'
import { closeSpellings, exactName, nameOptions, newGuestId, suggest } from './crew'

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
