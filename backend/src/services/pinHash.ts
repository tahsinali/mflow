// PIN hashing for the floor "login code + PIN" path. PINs are a low-security convenience credential
// (4+ digits, entered on a shared floor tablet — "not bank transfers"), NOT a password. They must
// never touch Firebase Auth (which enforces a 6-char password floor and can't verify a credential
// anyway), so we store a salted scrypt hash on the User doc and verify it ourselves before minting a
// Firebase custom token.
//
// scrypt is used deliberately over a fast hash: a 4-digit PIN has only ~10k combinations, so an
// attacker with the hash could brute-force a fast hash instantly. scrypt's work factor + a per-PIN
// random salt make offline guessing expensive, and the code-login route rate-limits online guessing.
// No new dependency — scrypt ships with Node's crypto.
import { scryptSync, randomBytes, timingSafeEqual } from 'crypto'

const KEYLEN = 32
const SALT_BYTES = 16

/** Produce a `saltHex:hashHex` string to store in User.pinHash. */
export function hashPin(pin: string): string {
  const salt = randomBytes(SALT_BYTES)
  const dk = scryptSync(pin, salt, KEYLEN)
  return `${salt.toString('hex')}:${dk.toString('hex')}`
}

/** Constant-time check of `pin` against a stored `saltHex:hashHex`. False (never throws) for any
 *  missing/malformed stored value — a user with no PIN set simply can't log in by code. */
export function verifyPin(pin: string, stored?: string | null): boolean {
  if (!stored) return false
  const [saltHex, hashHex] = stored.split(':')
  if (!saltHex || !hashHex) return false
  let target: Buffer
  try {
    target = Buffer.from(hashHex, 'hex')
  } catch {
    return false
  }
  if (target.length !== KEYLEN) return false
  const dk = scryptSync(pin, Buffer.from(saltHex, 'hex'), KEYLEN)
  return timingSafeEqual(dk, target)
}
