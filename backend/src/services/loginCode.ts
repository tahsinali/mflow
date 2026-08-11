import { randomInt } from 'crypto'
import User from '../models/User'

// 4-digit floor login codes live in the range 1000–9999 (always 4 digits, no leading-zero ambiguity
// when a worker reads "3421" off a card). Codes are globally unique across the User collection
// (see models/User.ts) so login-by-code needs no org context.
const MIN = 1000
const MAX = 9999

export const isValidLoginCode = (v: unknown): v is string => typeof v === 'string' && /^\d{4}$/.test(v)

/** Allocate a login code not currently held by any user. Tries random codes first (cheap when the
 *  pool of 9000 is nearly empty, which it always is for ~10 users); on the astronomically unlikely
 *  run of collisions, throws rather than loop forever. */
export async function generateLoginCode(): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const code = String(randomInt(MIN, MAX + 1))
    if (!(await User.exists({ loginCode: code }))) return code
  }
  throw new Error('could not allocate a free login code')
}
