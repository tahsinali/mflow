import { Router, raw } from 'express'
import { verifyResendSignature } from '../services/resendInbound'
import { processInboundGrn } from '../services/inboundGrn'
import { processInboundPo } from '../services/inboundPo'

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
    // One receiving domain, one webhook — the recipient address decides the pipeline. Try inbound PO
    // first; it returns `ignored` (no side effects) when no org claims the address as a PO mailbox, in
    // which case we fall through to the GRN pipeline. A PO address that matched but was rejected/handled
    // does NOT fall through (only a genuine no-match `ignored` does).
    const poOutcome = await processInboundPo(evtIn)
    if (poOutcome.status !== 'ignored') {
      // Log every terminal outcome so an inbound PO's fate is always traceable in Cloud Run logs
      // (buffered / grouped / skipped-duplicate / review / rejected / error), not just failures.
      console.log(`[webhook inbound-po] ${poOutcome.status} (${poOutcome.reason}) po=${poOutcome.poNumber ?? '—'} from=${evtIn.from}`)
      return res.json({ ok: true, pipeline: 'po', ...poOutcome })
    }
    const grnOutcome = await processInboundGrn(evtIn)
    console.log(`[webhook inbound-grn] ${grnOutcome.status} (${grnOutcome.reason})`)
    return res.json({ ok: true, pipeline: 'grn', ...grnOutcome })
  } catch (err) {
    console.error('[webhook resend-inbound]', err)
    return res.status(500).json({ error: 'inbound_failed' })   // transient — let Resend retry
  }
})

// ─── TEMPORARY diagnostic endpoint ────────────────────────────────────────────
// Periskope (WhatsApp) inbound webhook — captures the RAW payload so we can see the exact
// shape a group message arrives in (group id, sender waId/name, @-mention marker, media fields)
// before writing any parser. It does NOT act on messages; it only logs and acks 200. Remove once
// the payload shape is confirmed and the real inbound-chat pipeline replaces it.
//
// Point Periskope's webhook at:  POST /api/webhooks/periskope-inbound
// Optional gate: set PERISKOPE_WEBHOOK_TOKEN and pass it as ?token=… or an x-periskope-token header.
// (If the env var is unset the endpoint accepts anything — fine for a short-lived diagnostic.)
router.post('/periskope-inbound', raw({ type: '*/*', limit: '10mb' }), (req, res) => {
  const token = process.env.PERISKOPE_WEBHOOK_TOKEN
  if (token) {
    const got = req.header('x-periskope-token') ?? (req.query.token as string | undefined)
    if (got !== token) return res.status(401).json({ error: 'bad_token' })
  }

  const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('')
  const text = rawBody.toString('utf8')

  // Truncate long string values (base64 media) so structure stays visible without blowing the
  // Cloud Run log-line size limit — we want the SHAPE, not the image bytes.
  const trunc = (_k: string, v: unknown) =>
    typeof v === 'string' && v.length > 500 ? `«string len=${v.length}»` : v

  let pretty = text
  let topKeys = '—'
  try {
    const parsed = JSON.parse(text)
    pretty = JSON.stringify(parsed, trunc, 2)
    topKeys = parsed && typeof parsed === 'object' ? Object.keys(parsed).join(', ') : typeof parsed
  } catch {
    /* not JSON — log the raw text (also truncated) below */
    pretty = text.length > 5000 ? `${text.slice(0, 5000)}… «+${text.length - 5000} bytes»` : text
  }

  console.log(
    `[webhook periskope-inbound] ct=${req.header('content-type') ?? '—'} bytes=${rawBody.length} topKeys=[${topKeys}]\n${pretty}`,
  )
  return res.json({ ok: true, logged: true })
})

export default router
