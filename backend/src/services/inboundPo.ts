import Organization from '../models/Organization'
import PoDraft from '../models/PoDraft'
import { parsePoPdf, type ParsedPo } from './poParse'
import { fetchInboundPdfBase64, senderAllowed, extractEmail } from './resendInbound'
import { sendResendEmail, resolvePoRecipients, esc } from './email'
import { aggregatePoLines, rawLine, runPoNumber, determineLines, computeRunLabel } from './poRun'
import { parseDispatchTarget, isRush, dispatchDayKey, dueDateFromParsed } from './poDates'
import { shortNameMap } from './clientShortNames'

// Orchestrates one inbound `email.received` event into a PO run. The webhook route has already verified
// the Svix signature (proving the request is really from Resend); everything here is trust + parse +
// buffer. The PDF parse and SKU resolution REUSE the same services the manual upload page uses, so an
// auto-ingested PO produces an identical PoDraft — no parallel path to drift. This NEVER creates jobs:
// it only populates an editable draft. Same-client/same-day POs are HELD in a `buffering` draft so
// several MOKSH POs for one delivery day group into ONE run; the promotion sweep (inboundPoPromote)
// later either creates jobs (all SKUs confirmed) or drops the run to `review` for a human — nothing is
// ever created from a guess, and nothing is silently dropped (a weak parse still lands an editable
// draft and emails a human).

export interface InboundEmailEvent { emailId: string; from: string; to: string[]; subject?: string }

export type InboundPoStatus = 'buffered' | 'grouped' | 'review' | 'skipped' | 'rejected' | 'ignored' | 'error'
export interface InboundPoOutcome { status: InboundPoStatus; reason: string; poNumber?: string; draftId?: string }

// Strip plus-addressing (`po+foo@x` → `po@x`) and lower-case, so a tagged address still maps to the
// org that owns the base mailbox.
function normalizeRecipient(addr: string): string {
  const e = extractEmail(addr)
  const at = e.indexOf('@')
  if (at < 0) return e
  const local = e.slice(0, at).split('+')[0]
  return `${local}${e.slice(at)}`
}

// Find the (enabled) org whose inbound PO address matches any recipient of this email. Returns the org
// slug (== orgId) + its inboundPo settings, or null when no org claims the address (→ the webhook then
// falls through to the GRN pipeline).
export async function resolveInboundPoOrg(
  recipients: string[],
): Promise<{ orgId: string; inbound: { allowedSenders: string[]; bufferMinutes: number }; settings: any } | null> {
  const wanted = new Set(recipients.map(normalizeRecipient).filter(Boolean))
  if (!wanted.size) return null
  const orgs = await Organization.find({ 'settings.inboundPo.enabled': true }).select('slug settings').lean() as any[]
  for (const o of orgs) {
    const addr = normalizeRecipient(String(o?.settings?.inboundPo?.address ?? ''))
    if (addr && wanted.has(addr)) {
      return {
        orgId: o.slug,
        inbound: {
          allowedSenders: o.settings.inboundPo.allowedSenders ?? [],
          bufferMinutes: Number(o.settings.inboundPo.bufferMinutes) || 60,
        },
        settings: o.settings,
      }
    }
  }
  return null
}

const appBase = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')
const fmtDate = (d: Date | null) => d ? new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : 'an unspecified date'
const fmtTime = (d: Date | null) => d ? new Date(d).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) : ''

// Best-effort operator notification. Reuses the org's PO notify recipients (the configured System Admin
// distro); silent when none / no API key (sendResendEmail hard-returns). `link` deep-links to the
// specific draft when known, else the review list.
async function notify(settings: any, subject: string, lines: string[], link = '/po/list'): Promise<void> {
  const to = resolvePoRecipients(settings)
  if (!to.length) return
  const url = `${appBase()}${link}`
  const html = `<div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;color:#111">`
    + lines.map(l => `<p style="font-size:14px;margin:6px 0">${esc(l)}</p>`).join('')
    + `<p style="font-size:13px;margin-top:12px"><a href="${url}" style="color:#2563eb">Open in MFlow →</a></p></div>`
  await sendResendEmail(to, subject, html, lines.join('\n') + `\n\n${url}`)
}

// Dependency seam so tests can drive the orchestrator without network (Resend fetch + Claude parse).
export interface InboundPoDeps {
  fetchPdf?: (emailId: string, apiKey: string) => Promise<{ filename: string; base64: string } | null>
  parsePdf?: (base64: string) => Promise<ParsedPo>
}

// A parse is "good" enough to buffer/group automatically: a PO number + at least one line. Anything
// weaker still lands an editable draft (see below) but goes straight to a human, not the auto-group.
function goodParse(p: ParsedPo): boolean {
  return !!p.poNumber && Array.isArray(p.lines) && p.lines.length > 0
}

// A line whose unitPrice failed the qty×rate = printed-total reconcile (poParse.flagUnverifiedPrices):
// a likely wrong-column read. Such a PO must go to a human, never auto-buffer into a job at a bad price.
function pricesUnverified(p: ParsedPo): boolean {
  return (p.lines ?? []).some(l => l.priceUnverified)
}

export async function processInboundPo(
  evt: InboundEmailEvent, deps: InboundPoDeps = {}, now: Date = new Date(),
): Promise<InboundPoOutcome> {
  const fetchPdf = deps.fetchPdf ?? fetchInboundPdfBase64
  const parsePdf = deps.parsePdf ?? parsePoPdf

  const org = await resolveInboundPoOrg(evt.to ?? [])
  if (!org) return { status: 'ignored', reason: 'no_matching_org' }

  // Signature proves it's really Resend; the allowlist proves we trust THIS sender (the forwarder).
  if (!senderAllowed(evt.from, org.inbound.allowedSenders)) {
    await notify(org.settings, 'PO email from an un-allowlisted sender', [
      `An email with subject "${evt.subject ?? '(no subject)'}" arrived from ${extractEmail(evt.from)} but that sender is not on the inbound PO allowlist, so no PO was ingested.`,
      'Add the sender under System Admin → Inbound PO if it is legitimate, or upload the PO manually.',
    ])
    return { status: 'rejected', reason: 'sender_not_allowed' }
  }

  const apiKey = process.env.RESEND_API_KEY ?? ''

  try {
    const file = await fetchPdf(evt.emailId, apiKey)
    if (!file) {
      await notify(org.settings, 'PO email had no PDF to ingest', [
        `An email from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") had no PDF attachment, so no PO was ingested.`,
        'Forward the PO as a PDF, or enter it manually in MFlow.',
      ])
      return { status: 'error', reason: 'no_pdf' }
    }

    const parsed = await parsePdf(file.base64)

    // Duplicate guard: a re-forwarded PO that is already a member of ANY live draft (buffering, in
    // review, created, or completed) must not spawn a second run. Matches the manual upload's
    // po_already_completed / duplicate_po guards, extended to the buffering state.
    if (parsed.poNumber) {
      const existingMember = await PoDraft.findOne({
        orgId: org.orgId, status: { $ne: 'discarded' },
        $or: [{ 'sourcePos.poNumber': parsed.poNumber }, { poNumber: parsed.poNumber }],
      }).select('_id status poNumber').lean() as any
      if (existingMember) {
        // Never silent: tell a human WHY a forwarded PO produced nothing. A completed/created run means
        // it was already produced (re-ingesting would duplicate work); buffering/review means it's still
        // in the queue. Either way it is NOT re-ingested.
        const st = existingMember.status as string
        const alreadyProduced = st === 'completed' || st === 'created'
        await notify(org.settings, `PO already in MFlow — not re-ingested (${parsed.poNumber})`, [
          `A PO forwarded by ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") carries PO number ${parsed.poNumber}, which is already in MFlow as run "${existingMember.poNumber ?? parsed.poNumber}" (status: ${st}).`,
          alreadyProduced
            ? 'It was NOT re-ingested — that run was already produced, and re-creating it would duplicate the work. If this is genuinely a new order that happens to reuse the number, enter it manually and give it a distinct PO number.'
            : 'It was NOT added again — the existing draft is still open. Open it to review or create.',
        ], `/po/review/${existingMember._id}`)
        return { status: 'skipped', reason: 'duplicate', poNumber: parsed.poNumber }
      }
    }

    // Weak parse (no PO number or no lines): don't guess. Land an editable review draft so nothing is
    // lost + there's a deep link, and tell a human to check it. (The fully-editable table + add-row is
    // Phase 2; today they can still fix dates/mappings and Create.)
    // Route to a human (an editable review draft, nothing auto-created) when EITHER the parse is weak
    // (no PO number / no lines) OR a line's price failed the qty×rate = line-total reconcile — a likely
    // wrong-column read must never ride into a job unverified. Same draft either way; only the reason +
    // the emailed explanation differ.
    const weak = !goodParse(parsed)
    const priceGap = !weak && pricesUnverified(parsed)
    if (weak || priceGap) {
      const draft = await PoDraft.create({
        orgId: org.orgId, source: 'inbound_email', status: 'review',
        poNumber: parsed.poNumber || undefined, clientName: parsed.clientName, clientGstin: parsed.clientGstin,
        parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : undefined,
        parsedExpiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : undefined,
        sourcePos: [{ poNumber: parsed.poNumber || undefined, clientGstin: parsed.clientGstin,
          parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : null,
          parsedExpiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : null, lines: (parsed.lines ?? []).map(rawLine) }],
        lines: parsed.lines?.length ? await determineLines(org.orgId, parsed.clientGstin, parsed.clientName, aggregatePoLines([{ lines: parsed.lines.map(rawLine) }])) : [],
        createdBy: 'inbound-email',
      })
      const badSkus = (parsed.lines ?? []).filter(l => l.priceUnverified).map(l => l.clientSku)
      // Diagnostic only (never shown to a human) — the raw Claude-parsed fields aren't persisted
      // anywhere else, so without this a "why did this land in review" question is unanswerable after
      // the fact. Cheap and safe: fires once per review-routed PO, not on the happy path.
      console.log('[inbound-po] routed to review', {
        orgId: org.orgId, poNumber: parsed.poNumber, reason: weak ? 'weak_parse' : 'price_unverified',
        dispatchDate: parsed.dispatchDate, expiryDate: parsed.expiryDate,
        lines: (parsed.lines ?? []).map(l => ({ clientSku: l.clientSku, qty: l.qty, unitPrice: l.unitPrice, lineTotal: l.lineTotal, gstRate: l.gstRate, priceUnverified: l.priceUnverified })),
      })
      await notify(org.settings,
        weak ? 'PO email needs review — could not be read cleanly'
             : 'PO email needs review — a line price could not be verified',
        weak
          ? [ `A PO from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") was received but ${!parsed.poNumber ? 'no PO number' : 'no line items'} could be read from the PDF.`,
              'Open the draft in MFlow to check the details and enter what is missing, then Create.' ]
          : [ `A PO from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") was received, but the unit price on ${badSkus.length === 1 ? `SKU ${badSkus[0]}` : `SKUs ${badSkus.join(', ')}`} did not reconcile with the printed line total (quantity × rate ≠ line amount) — it may have been read from the wrong column (e.g. an MRP).`,
              'Open the draft in MFlow, check the unit price against the PO, and correct it before you Create.' ],
        `/po/review/${draft._id}`)
      return { status: 'review', reason: weak ? 'weak_parse' : 'price_unverified', poNumber: parsed.poNumber || undefined, draftId: String(draft._id) }
    }

    const parsedDate = parsed.dispatchDate ? parseDispatchTarget(parsed.dispatchDate) : null
    const parsedExpiry = parsed.expiryDate ? parseDispatchTarget(parsed.expiryDate) : null
    // The date that actually drives scheduling: one day before the PO's own expiry date when the
    // document shows one, NOT the raw printed delivery date — see poDates.dueDateFromParsed for why
    // (some clients, FirstClub notably, print the delivery date the same as the PO release date).
    const effectiveDate = dueDateFromParsed(parsedDate, parsedExpiry)
    const dayKey = effectiveDate ? dispatchDayKey(effectiveDate) : null

    // Try to GROUP into an open buffering run for the same client + same delivery day. Only when we
    // have a day to group on — a dateless PO can't group and lands in review below.
    if (dayKey) {
      const candidates = await PoDraft.find({ orgId: org.orgId, status: 'buffering', clientGstin: parsed.clientGstin })
      const run = candidates.find(d => {
        const dt = d.get('dispatchTargetDate') as Date | null
        return dt && dispatchDayKey(dt) === dayKey
      })
      if (run) {
        const sourcePos = (run.get('sourcePos') as any[] ?? []).map((s: any) => (s.toObject ? s.toObject() : s))
        sourcePos.push({
          poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
          parsedDispatchDate: parsedDate, parsedExpiryDate: parsedExpiry, lines: parsed.lines.map(rawLine),
        })
        const aggregated = aggregatePoLines(sourcePos.map(s => ({ lines: s.lines })))
        const lines = await determineLines(org.orgId, parsed.clientGstin, parsed.clientName, aggregated)
        // sourcePos just grew to 2+ (this run now combines multiple POs) — (re)compute the cosmetic label.
        const shortName = (await shortNameMap(org.orgId)).get(parsed.clientGstin) ?? null
        const runLabel = computeRunLabel(shortName, parsed.clientName, effectiveDate!)  // non-null: only reached inside `if (dayKey)`, which is truthy only when effectiveDate is set
        run.set({ sourcePos, lines, poNumber: runPoNumber(sourcePos), runLabel })
        run.markModified('sourcePos'); run.markModified('lines')
        await run.save()
        await notify(org.settings, `PO received & added to run — ${parsed.clientName || 'client'} (${parsed.poNumber})`, [
          `Received PO ${parsed.poNumber} from ${parsed.clientName || 'client'} and added it to the open run for delivery ${fmtDate(effectiveDate)} (now ${sourcePos.length} POs).`,
          `Jobs will be created automatically when the grouping window closes${fmtTime(run.get('bufferUntil') as Date) ? ` (around ${fmtTime(run.get('bufferUntil') as Date)})` : ''}.`,
        ], `/po/review/${run._id}`)
        return { status: 'grouped', reason: 'same_client_day', poNumber: parsed.poNumber, draftId: String(run._id) }
      }
    }

    // New run. When we have a delivery date, HOLD it as a buffering run so same-day siblings can join
    // before jobs are created (window fixed from this first PO). A dateless PO can't group and needs a
    // human to set the date anyway, so it goes straight to review.
    const sourcePos = [{
      poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
      parsedDispatchDate: parsedDate, parsedExpiryDate: parsedExpiry, lines: parsed.lines.map(rawLine),
    }]
    const lines = await determineLines(org.orgId, parsed.clientGstin, parsed.clientName, aggregatePoLines(sourcePos.map(s => ({ lines: s.lines }))))

    if (dayKey && effectiveDate) {
      const bufferUntil = new Date(now.getTime() + org.inbound.bufferMinutes * 60_000)
      const draft = await PoDraft.create({
        orgId: org.orgId, source: 'inbound_email', status: 'buffering', bufferUntil,
        poNumber: runPoNumber(sourcePos), clientName: parsed.clientName, clientGstin: parsed.clientGstin,
        parsedDispatchDate: parsedDate, parsedExpiryDate: parsedExpiry,
        dispatchTargetDate: effectiveDate, poExpiryDate: parsedExpiry ?? undefined, rush: isRush(effectiveDate, now),
        sourcePos, lines, createdBy: 'inbound-email',
      })
      await notify(org.settings, `PO received — ${parsed.clientName || 'client'} (${parsed.poNumber})`, [
        `Received PO ${parsed.poNumber} from ${parsed.clientName || 'client'} for delivery ${fmtDate(effectiveDate)}${parsedExpiry ? ` (one day before its ${fmtDate(parsedExpiry)} expiry)` : ''}.`,
        `Holding it until ${fmtTime(bufferUntil)} to group any same-day POs from this client, then jobs will be created automatically. No action needed unless a SKU needs confirming.`,
      ], `/po/review/${draft._id}`)
      return { status: 'buffered', reason: 'window_open', poNumber: parsed.poNumber, draftId: String(draft._id) }
    }

    // Dateless PO → review draft + notify (a human must set the delivery date before jobs can be made).
    const draft = await PoDraft.create({
      orgId: org.orgId, source: 'inbound_email', status: 'review',
      poNumber: runPoNumber(sourcePos), clientName: parsed.clientName, clientGstin: parsed.clientGstin,
      sourcePos, lines, createdBy: 'inbound-email',
    })
    await notify(org.settings, 'PO received — set a delivery date to create jobs', [
      `A PO from ${extractEmail(evt.from)} (${parsed.clientName || 'client'}, ${parsed.poNumber}) was received, but no delivery/dispatch date could be read from it.`,
      'Open the draft in MFlow, set the delivery date, and Create.',
    ], `/po/review/${draft._id}`)
    return { status: 'review', reason: 'no_date', poNumber: parsed.poNumber, draftId: String(draft._id) }
  } catch (err) {
    // Details stay server-side; the operator email is deliberately non-technical + actionable. The
    // failure-notify is itself best-effort so a mail hiccup can't mask the original error in the log.
    console.error('[inbound-po] pipeline failed', { orgId: org.orgId, from: extractEmail(evt.from), emailId: evt.emailId }, err)
    await notify(org.settings, 'PO email could not be processed — please enter it manually', [
      `A PO from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") could not be processed because of an unexpected error, so it was NOT ingested.`,
      'The attachment likely could not be read or parsed. Please open the original email and upload/enter the PO in MFlow.',
    ]).catch(e => console.error('[inbound-po] failure-notify failed', e))
    return { status: 'error', reason: 'exception' }
  }
}
