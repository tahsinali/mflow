// Preflight: is the backend's Firebase Admin credential (gcloud ADC) valid?
//
// Backend Firebase Admin is initialized WITHOUT an explicit credential, so it uses Application
// Default Credentials. When those expire (invalid_grant / invalid_rapt = reauth required), every
// backend RTDB op HANGS instead of failing — which silently breaks things like the test-data
// purge. This check probes the credential directly (it rejects fast when expired) so you find out
// BEFORE a testing session, not mid-way through.
//
// Exit 0 = OK to test.  Exit 1 = re-auth needed.
import dotenv from 'dotenv'
dotenv.config()
import { applicationDefault } from 'firebase-admin/app'

const TIMEOUT_MS = 10000

function fail(reason: string, detail?: string): never {
  console.error('✗ ADC INVALID — backend RTDB ops (timer cleanup, rules deploy) will hang/fail.')
  console.error(`  Reason: ${reason}`)
  if (detail) console.error(`  Detail: ${detail.slice(0, 200)}`)
  console.error('')
  console.error('  Fix:   gcloud auth application-default login')
  console.error('  Then:  restart the backend (./dev.sh) so it picks up the new credentials.')
  console.error('')
  process.exit(1)
}

async function main() {
  let cred
  try {
    cred = applicationDefault()
  } catch (e: any) {
    fail('No Application Default Credentials found.', String(e?.message ?? e))
  }

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`timeout after ${TIMEOUT_MS}ms`)), TIMEOUT_MS),
  )

  try {
    await Promise.race([cred!.getAccessToken(), timeout])
  } catch (e: any) {
    const msg = String(e?.message ?? e)
    if (/invalid_grant|invalid_rapt|reauth/i.test(msg)) fail('Credentials expired — reauth required.', msg)
    fail('Could not fetch a Google access token.', msg)
  }

  console.log('✓ ADC OK — Firebase Admin credentials valid; backend RTDB will work.')
  process.exit(0)
}

main()
