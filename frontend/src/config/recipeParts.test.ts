import { expect, test } from 'vitest'
import { toParts, toFraction, isFull, totalText } from './recipeParts'
import { parseTsv } from '../inventory/useGridClipboard'

test('parts of 100 ⇄ stored fraction', () => {
  expect(toParts(0.67)).toBe(67)
  expect(toParts(0.005)).toBe(0.5)
  expect(toFraction(18)).toBe(0.18)
  expect([33.33, 33.33, 33.34].map(toFraction).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9)
})

test('a recipe is full only at 100', () => {
  expect(isFull(100)).toBe(true)
  expect(isFull(100.001)).toBe(true)        // rounding of a typed decimal
  expect(isFull(100.01)).toBe(false)        // the multigrain recipe on file today
  expect(isFull(99.5)).toBe(false)
  expect(totalText(92.5)).toBe('92.5 of 100 — 7.5 to go')
  expect(totalText(100.2)).toBe('100.2 of 100 — 0.2 over')
})

test('clipboard text from Excel / Sheets', () => {
  expect(parseTsv('Additive\tCocoa Powder\t5\r\nAdditive\tSalt\t0.5\r\n')).toEqual([['Additive', 'Cocoa Powder', '5'], ['Additive', 'Salt', '0.5']])
  expect(parseTsv('42')).toEqual([['42']])
})

test('a pasted formula-guarded value comes back as typed', () => {
  expect(parseTsv("'=1+1\tCocoa")).toEqual([['=1+1', 'Cocoa']])
  expect(parseTsv("O'Brien")).toEqual([["O'Brien"]])
})
