import Organization from '../models/Organization'
import BlinkitSession from '../models/BlinkitSession'
import { fetchInboundEmailText, senderAllowed, extractEmail, FORWARDING_CONFIRMATION_SENDER } from './resendInbound'
import type { InboundEmailEvent } from './inboundGrn'

// Blinkit login OTPs, forwarded from the login mailbox by a Gmail filter to the org's
// settings.blinkitPulse.otpAddress. The code is parked on BlinkitSession.pendingOtp, where the waiting
// pulse run (blinkitPortal.otpLogin) picks it up — and only if it arrived after that run asked for it.
//
// The code is never logged. A forged email can at worst plant a wrong code, which makes that one login
// fail; it can't reach anything else, because the code is only ever sent back to Blinkit.

export type InboundOtpStatus = 'stored' | 'rejected' | 'skipped' | 'ignored' | 'error'

// The code, read off the OTP email: every standalone 4–8 digit number (a bare year is never a code),
// and if there are several, the one nearest OTP / code wording. Ambiguous ⇒ null rather than a guess.
export function extractOtp(text: string, subject = ''): string | null {
  const all = `${subject}\n${text}`
  const nums = [...all.matchAll(/(?<![\d,:/-]|\d\.)\b(\d{4,8})\b(?![\d,:/-]|\.\d)/g)]
    .filter(m => !/^(19|20)\d\d$/.test(m[1]))
  const distinct = [...new Set(nums.map(m => m[1]))]
  if (distinct.length <= 1) return distinct[0] ?? null
  const words = [...all.matchAll(/otp|one[\s-]?time\s+password|verification\s+code|login\s+code|\bcode\b/gi)].map(m => m.index!)
  if (!words.length) return null
  const dist = (i: number) => Math.min(...words.map(w => Math.abs(w - i)))
  const ranked = nums.map(m => ({ n: m[1], d: dist(m.index!) })).sort((a, b) => a.d - b.d)
  return ranked.length > 1 && ranked[0].d === ranked[1].d && ranked[0].n !== ranked[1].n ? null : ranked[0].n
}

function normalizeRecipient(addr: string): string {
  const e = extractEmail(addr)
  const at = e.indexOf('@')
  return at < 0 ? e : `${e.slice(0, at).split('+')[0]}${e.slice(at)}`
}

export async function resolveBlinkitOtpOrg(recipients: string[]) {
  const wanted = new Set(recipients.map(normalizeRecipient).filter(Boolean))
  if (!wanted.size) return null
  const orgs = await Organization.find({ 'settings.blinkitPulse.enabled': true })
    .select('slug settings.blinkitPulse.otpAddress settings.blinkitPulse.otpSenders').lean() as any[]
  for (const o of orgs) {
    const addr = normalizeRecipient(String(o?.settings?.blinkitPulse?.otpAddress ?? ''))
    if (addr && wanted.has(addr)) return { orgId: o.slug as string, otpSenders: (o.settings.blinkitPulse.otpSenders ?? []) as string[] }
  }
  return null
}

export async function processInboundBlinkitOtp(evt: InboundEmailEvent): Promise<{ status: InboundOtpStatus; reason: string }> {
  const org = await resolveBlinkitOtpOrg(evt.to ?? [])
  if (!org) return { status: 'ignored', reason: 'no_org_for_address' }
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) return { status: 'error', reason: 'no_api_key' }

  // Setting up the Gmail forward sends a confirmation code from Google. Log it so it can be read out of
  // the service log — that's the one step of the setup that needs a human.
  if (extractEmail(evt.from) === FORWARDING_CONFIRMATION_SENDER) {
    const body = await fetchInboundEmailText(evt.emailId, apiKey).catch(() => '')
    console.log(`[inbound-blinkit-otp] Gmail forwarding confirmation for ${org.orgId} — subject: ${evt.subject ?? '—'}\n${body.slice(0, 2000)}`)
    return { status: 'skipped', reason: 'forwarding_confirmation' }
  }
  if (!senderAllowed(evt.from, org.otpSenders)) {
    console.warn(`[inbound-blinkit-otp] rejected ${extractEmail(evt.from)} for ${org.orgId} — subject: ${evt.subject ?? '—'}`)
    return { status: 'rejected', reason: 'sender_not_allowed' }
  }
  const text = await fetchInboundEmailText(evt.emailId, apiKey)
  const code = extractOtp(text, evt.subject ?? '')
  if (!code) {
    console.warn(`[inbound-blinkit-otp] no code found in mail from ${extractEmail(evt.from)} for ${org.orgId} — subject: ${evt.subject ?? '—'}`)
    return { status: 'skipped', reason: 'no_code_found' }
  }
  await BlinkitSession.updateOne({ orgId: org.orgId }, { $set: { pendingOtp: { code, receivedAt: new Date() } } }, { upsert: true })
  return { status: 'stored', reason: 'ok' }
}
