import crypto from 'crypto'

// AES-256-GCM for small secrets we must store but never show — today, the Blinkit portal tokens.
// The key is BLINKIT_TOKEN_KEY: 32 random bytes, base64 (`openssl rand -base64 32`), set on Cloud Run.
// Output is `v1.<iv>.<tag>.<ciphertext>` (base64url), so a future key/format change can be told apart.

export class SecretBoxError extends Error {}

function key(): Buffer {
  const raw = process.env.BLINKIT_TOKEN_KEY ?? ''
  const k = Buffer.from(raw, 'base64')
  if (k.length !== 32) throw new SecretBoxError('no_token_key')
  return k
}

export function seal(plain: string): string {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv)
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.')
}

export function open(sealed: string): string {
  const [v, iv, tag, ct] = String(sealed ?? '').split('.')
  if (v !== 'v1' || !iv || !tag || ct === undefined) throw new SecretBoxError('bad_sealed_value')
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'))
  d.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8')
}
