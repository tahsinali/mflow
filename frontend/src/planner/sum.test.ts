import { expect, test } from 'vitest'
import { sumOf, sumTyping } from './sum'

test('a box adds up: "=" totals as you type, and a sum left without "=" still counts', () => {
  expect(sumTyping('24+24=')).toBe('48')
  expect(sumTyping('24+24')).toBe('24+24')
  expect(sumTyping('12+12+6=')).toBe('30')
  expect(sumTyping('1a2+3=')).toBe('15')            // stray characters dropped
  expect(sumTyping('1.5+0.25=', true)).toBe('1.75')
  expect(sumTyping('1.5+1=')).toBe('16')            // no decimals: the "." is dropped
  expect(sumTyping('=')).toBe('')
  expect(sumOf('24+24')).toBe(48)
  expect(sumOf('24+')).toBe(24)
  expect(sumOf('')).toBeNull()
  expect(sumOf('7')).toBe(7)
})
