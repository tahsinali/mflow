import { expect, test } from 'vitest'
import { packagingProblem } from './BomCsv'

test('BOM packaging rule — labels or a printed pouch, as the server enforces', () => {
  expect(packagingProblem(['blank_pouch', 'front_label', 'back_label'])).toBeNull()
  expect(packagingProblem(['printed_pouch'])).toBeNull()
  expect(packagingProblem(['printed_pouch', 'back_label'])).toMatch(/both/)
  expect(packagingProblem(['blank_pouch'])).toMatch(/needs labels/)
  expect(packagingProblem(['printed_pouch', 'jar'])).toMatch(/blank pouch/)
})
