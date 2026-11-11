import { Router, raw } from 'express'
import { verifyResendSignature } from '../services/resendInbound'
import { processInboundGrn } from '../services/inboundGrn'
import { processInboundPo } from '../services/inboundPo'
import { processInboundSales } from '../services/inboundSales'
import { processInboundDebitNote } from '../services/inboundDebitNote'
import { processInboundPayment } from '../services/inboundPayment'
import { processInboundBlinkitOtp } from '../services/inboundBlinkitOtp'

// Unauthenticated ingress for provider webhooks — there is NO Firebase token here, so trust is
// established by the provider's signature instead. This router is mounted BEFORE the global
// express.json() so it can read the raw request bytes (signature is over the exact body).
const router = Router()

// Resend inbound email → GRN. Verifies the Svix signature, then hands the metadata to the inbound
// pipeline (which fetches the attachment, parses, and auto-files or flags for review). Always acks
// 2xx for handled outcomes so Resend doesn't retry; only an UNEXPECTED throw returns 500 (→ retry).
router.post('/resend-inbound', raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  const secret = process.env.RESEND_INBOUND_SECRET
  if (!secret) return res.status(503).json({ error: 'inbound_disabled' })

  const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('')
  const ok = verifyResendSignature(secret, {
    id: req.header('svix-id'), timestamp: req.header('svix-timestamp'), signature: req.header('svix-signature'),
  }, rawBody)
  if (!ok) return res.status(401).json({ error: 'bad_signature' })

  let evt: any
  try { evt = JSON.parse(rawBody.toString('utf8')) } catch { return res.status(400).json({ error: 'bad_json' }) }
  if (evt?.type !== 'email.received') return res.json({ ok: true, ignored: true })

  const d = evt.data ?? {}
  const to = Array.isArray(d.to) ? d.to : [d.to].filter(Boolean)
  const evtIn = { emailId: String(d.email_id ?? ''), from: String(d.from ?? ''), to, subject: d.subject }
  try {
    // One receiving domain, one webhook — the recipient address decides the pipeline, and each stage
    // returns `ignored` (no side effects) when no org claims the address, falling through to the next.
    // A stage that MATCHED but rejected/handled the mail does NOT fall through; only a genuine
    // no-match does. Order is Blinkit OTP → sales → PO → payment → debit note → GRN; GRN is last because it is the catch-all, and
    // debit note sits right before it because both arrive at the same forwarded mailbox (subject decides).

    // Blinkit login OTPs for the daily pulse — a one-line code, claimed by its own address.
    const otpOutcome = await processInboundBlinkitOtp(evtIn)
    if (otpOutcome.status !== 'ignored') {
      console.log(`[webhook inbound-blinkit-otp] ${otpOutcome.status} (${otpOutcome.reason}) from=${evtIn.from}`)
      return res.json({ ok: true, pipeline: 'blinkit_otp', ...otpOutcome })
    }

    // Channel sell-through exports (fixed-schema CSV, no model, safe to re-forward).
    const salesOutcome = await processInboundSales(evtIn)
    if (salesOutcome.status !== 'ignored') {
      console.log(`[webhook inbound-sales] ${salesOutcome.status} (${salesOutcome.reason}) channel=${salesOutcome.channel ?? '—'} +${salesOutcome.inserted ?? 0}/=${salesOutcome.unchanged ?? 0} from=${evtIn.from}`)
      return res.json({ ok: true, pipeline: 'sales', ...salesOutcome })
    }

    const poOutcome = await processInboundPo(evtIn)
    if (poOutcome.status !== 'ignored') {
      // Log every terminal outcome so an inbound PO's fate is always traceable in Cloud Run logs
      // (buffered / grouped / skipped-duplicate / review / rejected / error), not just failures.
      console.log(`[webhook inbound-po] ${poOutcome.status} (${poOutcome.reason}) po=${poOutcome.poNumber ?? '—'} from=${evtIn.from}`)
      return res.json({ ok: true, pipeline: 'po', ...poOutcome })
    }
    // Payment advices (Zoho / Eternal) arrive at the GRN inbox too, claimed by their original sender — before the
    // debit-note stage, which ignores them anyway, and well before the GRN catch-all that would misread them.
    const payOutcome = await processInboundPayment(evtIn)
    if (payOutcome.status !== 'ignored') {
      console.log(`[webhook inbound-payment] ${payOutcome.status} (${payOutcome.reason}) from=${evtIn.from}`)
      return res.json({ ok: true, pipeline: 'payment', status: payOutcome.status, reason: payOutcome.reason })
    }
    const dnOutcome = await processInboundDebitNote(evtIn)
    if (dnOutcome.status !== 'ignored') {
      console.log(`[webhook inbound-debit-note] ${dnOutcome.status} (${dnOutcome.reason}) dn=${dnOutcome.number ?? '—'} from=${evtIn.from}`)
      return res.json({ ok: true, pipeline: 'debit_note', ...dnOutcome })
    }
    const grnOutcome = await processInboundGrn(evtIn)
    console.log(`[webhook inbound-grn] ${grnOutcome.status} (${grnOutcome.reason})`)
    return res.json({ ok: true, pipeline: 'grn', ...grnOutcome })
  } catch (err) {
    console.error('[webhook resend-inbound]', err)
    return res.status(500).json({ error: 'inbound_failed' })   // transient — let Resend retry
  }
})

export default router
