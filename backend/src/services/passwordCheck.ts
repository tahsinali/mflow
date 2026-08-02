// Verifying a user's *current* password. The Firebase Admin SDK can set a password but can never
// check one, so the only way to make self-service change mean "prove you know the old one" is the
// Identity Toolkit REST endpoint that the client SDK itself signs in against.
//
// FIREBASE_WEB_API_KEY is NOT a secret. The identical value already ships inside the frontend bundle
// (frontend/src/firebase.ts reads VITE_FIREBASE_API_KEY). It identifies the Firebase project; it
// authorizes nothing on its own. Copy the same value into backend/.env and the Cloud Run service.

const ENDPOINT = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword'

/** The check could not be performed — misconfiguration or an upstream failure. Distinct from "the
 *  password was wrong" so the route can fail closed loudly instead of blaming the user's typing. */
export class PasswordCheckUnavailable extends Error {}

/**
 * True if `password` is the current password for `email`.
 * Throws PasswordCheckUnavailable when the answer isn't knowable (no API key, upstream 5xx,
 * rate-limited, account disabled) — callers must NOT treat a throw as a wrong password.
 */
export async function verifyPassword(email: string, password: string): Promise<boolean> {
  const key = process.env.FIREBASE_WEB_API_KEY
  if (!key) throw new PasswordCheckUnavailable('FIREBASE_WEB_API_KEY is not set')

  let res: Response
  try {
    res = await fetch(`${ENDPOINT}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // returnSecureToken must be true — the endpoint rejects false. The tokens it mints are
      // discarded here, and the caller revokes them moments later as part of the change.
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    })
  } catch (err) {
    throw new PasswordCheckUnavailable(`identitytoolkit unreachable: ${String(err)}`)
  }

  if (res.ok) return true
  if (res.status !== 400) throw new PasswordCheckUnavailable(`identitytoolkit responded ${res.status}`)

  // A 400 is the "credentials rejected" family, but it also carries conditions that are emphatically
  // not "you typed the old password wrong" — surfacing those as wrong_password would send a
  // locked-out user round in circles retyping a password that was correct all along.
  const message = await res.text().catch(() => '')
  if (/TOO_MANY_ATTEMPTS|USER_DISABLED|OPERATION_NOT_ALLOWED|API key not valid/i.test(message)) {
    throw new PasswordCheckUnavailable(`identitytoolkit rejected: ${message.slice(0, 200)}`)
  }
  return false
}
