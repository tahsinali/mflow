import { test } from 'vitest'
import assert from 'assert'
import { amountInWords } from './services/amountInWords'

test('amount-in-words pure-function assertions', () => {
  assert.equal(amountInWords(0), 'Zero Rupees Only')
  assert.equal(amountInWords(5), 'Five Rupees Only')
  assert.equal(amountInWords(100), 'One Hundred Rupees Only')
  assert.equal(amountInWords(1234.5), 'One Thousand Two Hundred Thirty Four Rupees and Fifty Paise Only')
  assert.equal(amountInWords(100000), 'One Lakh Rupees Only')
  assert.equal(amountInWords(12345678), 'One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Rupees Only')
})
