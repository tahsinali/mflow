import Organization from '../models/Organization'
import PoDraft from '../models/PoDraft'
import { parsePoPdf, type ParsedPo } from './poParse'
import { normalizeGstInclusivePrices } from './poPriceGst'
import { fetchInboundPdfBase64, fetchInboundEmailText, senderAllowed, extractEmail } from './resendInbound'
import { sendResendEmail, resolvePoRecipients, esc } from './email'
import { aggregatePoLines, rawLine, runPoNumber, determineLines } from './poRun'
import { parseDispatchTarget, isRush, dispatchDayKey, dueDateFromParsed } from './poDates'
import { fixedPoDate } from './clientPoDates'
import {
  applyPoRevision, diffPoDates, diffPoLines, findMember, hasLineChanges, mentionsRevision, recordExpiryExtension,
  summarizeLineDiff, type RevisedPo,
} from './poRevision'
import { emitFlag } from './flags'
import { savePoFile } from './grnFileStore'
import { withLease } from './lease'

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

export type InboundPoStatus = 'buffered' | 'grouped' | 'revised' | 'revision_review' | 'review' | 'skipped' | 'rejected' | 'ignored' | 'error'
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
  // The covering note. Only fetched when a repeat PO number turns out to order something DIFFERENT —
  // that is the only moment the word "amendment"/"revised" decides anything, so no happy-path email
  // pays for the extra Resend call.
  fetchText?: (emailId: string, apiKey: string) => Promise<string>
  saveFile?: (orgId: string, file: { filename: string; base64: string }) => Promise<string | null>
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
    // Keep the PDF so Sales Orders / Dispatcher can open it (30 days — grnFileStore). Saved only where a PO is
    // actually written, so a skipped re-forward stores nothing. Best-effort: null on failure.
    const saveFile = deps.saveFile ?? savePoFile
    const fileUrl = () => saveFile(org.orgId, file)
    await normalizeGstInclusivePrices(org.orgId, parsed.clientGstin, parsed.lines ?? [])

    // A PO number we ALREADY hold. Two very different things arrive this way: a pointless re-forward,
    // and a client REVISION (an "amendment"/"revised" PO). Telling them apart is a content question —
    // see handleRepeatPoNumber — so this no longer blanket-skips.
    if (parsed.poNumber) {
      const existingMember = await PoDraft.findOne({
        orgId: org.orgId, status: { $ne: 'discarded' },
        $or: [{ 'sourcePos.poNumber': parsed.poNumber }, { poNumber: parsed.poNumber }],
      })
      if (existingMember) return handleRepeatPoNumber(org, evt, parsed, existingMember, deps, apiKey, fileUrl)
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
    // A client with a "N days after PO date" rule: dispatch target = expiry = the PO's own (printed) date + N
    // (services/clientPoDates). Overrides the parsed dates.
    const fixed = await fixedPoDate(org.orgId, parsed.clientGstin, parsed.poDate, now)
    const fixedDate = fixed?.date ?? null
    const fixedNote = fixed ? ` (expires the same day — ${fixed.days} days after ${fixed.basis === 'po_pdf' ? 'the PO date' : 'receipt, as the PO shows no date'})` : ''
    if (weak || priceGap) {
      const draft = await PoDraft.create({
        orgId: org.orgId, source: 'inbound_email', status: 'review',
        poNumber: parsed.poNumber || undefined, clientName: parsed.clientName, clientGstin: parsed.clientGstin,
        parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : undefined,
        parsedExpiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : undefined,
        parsedPoDate: parsed.poDate ?? undefined,
        sourcePos: [{ poNumber: parsed.poNumber || undefined, clientGstin: parsed.clientGstin,
          parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : null,
          parsedExpiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : null, parsedPoDate: parsed.poDate ?? undefined, deliveryAddress: parsed.deliveryAddress, billingAddress: parsed.billingAddress,
          lines: (parsed.lines ?? []).map(rawLine), fileUrl: await fileUrl() }],
        lines: parsed.lines?.length ? await determineLines(org.orgId, parsed.clientGstin, parsed.clientName, aggregatePoLines([{ lines: parsed.lines.map(rawLine) }])) : [],
        ...(fixedDate ? { dispatchTargetDate: fixedDate, poExpiryDate: fixedDate, rush: isRush(fixedDate, now) } : {}),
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
    const effectiveDate = fixedDate ?? dueDateFromParsed(parsedDate, parsedExpiry)
    const expiryDate = fixedDate ?? parsedExpiry
    const dayKey = effectiveDate ? dispatchDayKey(effectiveDate) : null

    // Try to GROUP into an open buffering run for the same client + same delivery day, else open one.
    // Moksh forwards a day's POs together, and each takes seconds to parse, so they reach this point
    // within a second of each other. Without the lease, each saw "no open run yet" and opened its own
    // (one PO split off on 6, 9, 11 and 13 Nov 2026), and two joining at once could overwrite each
    // other's append. The lease makes find-or-create-and-append one step per client + day.
    if (dayKey && effectiveDate) {
      const savedFileUrl = await fileUrl()
      return await withLease(`inbound-po|${org.orgId}|${parsed.clientGstin ?? ''}|${dayKey}`, async () => {
        const candidates = await PoDraft.find({ orgId: org.orgId, status: 'buffering', clientGstin: parsed.clientGstin })
        const run = candidates.find(d => {
          const dt = d.get('dispatchTargetDate') as Date | null
          return dt && dispatchDayKey(dt) === dayKey
        })
        if (run) {
          const sourcePos = (run.get('sourcePos') as any[] ?? []).map((s: any) => (s.toObject ? s.toObject() : s))
          // The same PO forwarded twice at once passed the "already held" check above together; only the
          // lease holder sees the other copy, so check again here rather than group a duplicate.
          if (parsed.poNumber && sourcePos.some((s: any) => s.poNumber === parsed.poNumber)) {
            return { status: 'skipped', reason: 'duplicate', poNumber: parsed.poNumber, draftId: String(run._id) }
          }
          sourcePos.push({
            poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
            parsedDispatchDate: parsedDate, parsedExpiryDate: parsedExpiry, parsedPoDate: parsed.poDate ?? undefined, deliveryAddress: parsed.deliveryAddress, billingAddress: parsed.billingAddress,
            lines: parsed.lines.map(rawLine), fileUrl: savedFileUrl,
          })
          const aggregated = aggregatePoLines(sourcePos.map(s => ({ lines: s.lines })))
          const lines = await determineLines(org.orgId, parsed.clientGstin, parsed.clientName, aggregated)
          run.set({ sourcePos, lines, poNumber: runPoNumber(sourcePos) })
          run.markModified('sourcePos'); run.markModified('lines')
          await run.save()
          await notify(org.settings, `PO received & added to run — ${parsed.clientName || 'client'} (${parsed.poNumber})`, [
            `Received PO ${parsed.poNumber} from ${parsed.clientName || 'client'} and added it to the open run for delivery ${fmtDate(effectiveDate)} (now ${sourcePos.length} POs).`,
            `Jobs will be created automatically when the grouping window closes${fmtTime(run.get('bufferUntil') as Date) ? ` (around ${fmtTime(run.get('bufferUntil') as Date)})` : ''}.`,
          ], `/po/review/${run._id}`)
          return { status: 'grouped', reason: 'same_client_day', poNumber: parsed.poNumber, draftId: String(run._id) }
        }

        // New run. When we have a delivery date, HOLD it as a buffering run so same-day siblings can join
        // before jobs are created (window fixed from this first PO). A dateless PO can't group and needs a
        // human to set the date anyway, so it goes straight to review.
        const sourcePos = [{
          poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
          parsedDispatchDate: parsedDate, parsedExpiryDate: parsedExpiry, parsedPoDate: parsed.poDate ?? undefined, deliveryAddress: parsed.deliveryAddress, billingAddress: parsed.billingAddress,
          lines: parsed.lines.map(rawLine), fileUrl: savedFileUrl,
        }]
        const lines = await determineLines(org.orgId, parsed.clientGstin, parsed.clientName, aggregatePoLines(sourcePos.map(s => ({ lines: s.lines }))))
        const bufferUntil = new Date(now.getTime() + org.inbound.bufferMinutes * 60_000)
        const draft = await PoDraft.create({
          orgId: org.orgId, source: 'inbound_email', status: 'buffering', bufferUntil,
          poNumber: runPoNumber(sourcePos), clientName: parsed.clientName, clientGstin: parsed.clientGstin,
          parsedDispatchDate: parsedDate, parsedExpiryDate: parsedExpiry, parsedPoDate: parsed.poDate ?? undefined,
          dispatchTargetDate: effectiveDate, poExpiryDate: expiryDate ?? undefined, rush: isRush(effectiveDate, now),
          sourcePos, lines, createdBy: 'inbound-email',
        })
        await notify(org.settings, `PO received — ${parsed.clientName || 'client'} (${parsed.poNumber})`, [
          `Received PO ${parsed.poNumber} from ${parsed.clientName || 'client'} for delivery ${fmtDate(effectiveDate)}${fixed ? fixedNote : parsedExpiry ? ` (one day before its ${fmtDate(parsedExpiry)} expiry)` : ''}.`,
          `Holding it until ${fmtTime(bufferUntil)} to group any same-day POs from this client, then jobs will be created automatically. No action needed unless a SKU needs confirming.`,
        ], `/po/review/${draft._id}`)
        return { status: 'buffered', reason: 'window_open', poNumber: parsed.poNumber, draftId: String(draft._id) }
      })
    }

    // Dateless PO → review draft + notify (a human must set the delivery date before jobs can be made).
    const sourcePos = [{
      poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
      parsedDispatchDate: parsedDate, parsedExpiryDate: parsedExpiry, parsedPoDate: parsed.poDate ?? undefined, deliveryAddress: parsed.deliveryAddress, billingAddress: parsed.billingAddress,
      lines: parsed.lines.map(rawLine), fileUrl: await fileUrl(),
    }]
    const lines = await determineLines(org.orgId, parsed.clientGstin, parsed.clientName, aggregatePoLines(sourcePos.map(s => ({ lines: s.lines }))))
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

// --- a PO number we already hold -----------------------------------------------------------------
// Two signals decide what happens, and both are needed:
//   SUBSTANCE — does this document order something different from the version we hold? (a pure diff)
//   INTENT    — does the client's subject/covering note call it an amendment or revision?
//
//   keyword + diff  → apply it (services/poRevision.ts)
//   keyword, no diff→ nothing to do; the existing "already in MFlow" ack
//   diff, no keyword→ REPORT it, change nothing. This is the dangerous case — the amended PDF forwarded
//                     with no cover note, whose only tell is an extra "Amendment Lines" page the parser
//                     never sees. It used to be swallowed as a duplicate; now it pages a human.
//   no diff, no kw  → the existing "already in MFlow" ack (a re-forward)
async function handleRepeatPoNumber(
  org: { orgId: string; settings: any }, evt: InboundEmailEvent, parsed: ParsedPo, draft: any,
  deps: InboundPoDeps, apiKey: string, fileUrl: () => Promise<string | null> = async () => null,
): Promise<InboundPoOutcome> {
  const poNumber = parsed.poNumber as string
  const status = draft.get('status') as string
  const link = `/po/review/${draft._id}`
  const who = extractEmail(evt.from)
  const subject = evt.subject ?? '(no subject)'
  const runLabel = (draft.get('poNumber') as string) ?? poNumber
  const clientName = (draft.get('clientName') as string) || 'client'

  const revised: RevisedPo = {
    poNumber, clientGstin: parsed.clientGstin,
    lines: (parsed.lines ?? []).map(rawLine),
    dispatchDate: parsed.dispatchDate ? parseDispatchTarget(parsed.dispatchDate) : null,
    expiryDate: parsed.expiryDate ? parseDispatchTarget(parsed.expiryDate) : null,
    deliveryAddress: parsed.deliveryAddress ?? null, billingAddress: parsed.billingAddress ?? null,
  }

  // SUBSTANCE first — it is pure and free, so an ordinary re-forward never pays for the body fetch.
  const stored = findMember(draft, poNumber)
  const lineDiff = diffPoLines(stored.lines, revised.lines)
  const dateDiff = diffPoDates(stored.dispatchDate, stored.expiryDate, revised.dispatchDate, revised.expiryDate)
  // Only what actually moved — an unchanged date never appears, so the email never sends anyone to check it.
  const delta = [
    ...summarizeLineDiff(lineDiff),
    ...(dateDiff.dispatchMoved ? [`• Delivery date: ${fmtDate(dateDiff.oldDispatch)} → ${fmtDate(dateDiff.newDispatch)}`] : []),
    ...(dateDiff.expiryMoved ? [`• PO expiry: ${fmtDate(dateDiff.oldExpiry)} → ${fmtDate(dateDiff.newExpiry)}`] : []),
  ]

  if (!hasLineChanges(lineDiff) && !dateDiff.changed) {
    // Unchanged re-forward: the original behaviour, unchanged.
    const alreadyProduced = status === 'completed' || status === 'created'
    await notify(org.settings, `PO already in MFlow — not re-ingested (${poNumber})`, [
      `A PO forwarded by ${who} ("${subject}") carries PO number ${poNumber}, which is already in MFlow as run "${runLabel}" (status: ${status}), and it orders exactly what we already hold.`,
      alreadyProduced
        ? 'It was NOT re-ingested — that run was already produced, and re-creating it would duplicate the work. If this is genuinely a new order that happens to reuse the number, enter it manually and give it a distinct PO number.'
        : 'It was NOT added again — the existing draft is still open. Open it to review or create.',
    ], link)
    return { status: 'skipped', reason: 'duplicate', poNumber, draftId: String(draft._id) }
  }

  // Expiry-only re-send (same lines, same delivery date): the client moving the validity of a PO we haven't
  // filled yet — Hyperpure re-sends the whole PO every time it does. Recorded without asking for intent
  // (member expiry + revision history only; nothing else in the document is written), and reported.
  if (!hasLineChanges(lineDiff) && !dateDiff.dispatchMoved && revised.expiryDate) {
    const recorded = await recordExpiryExtension(draft, poNumber, revised.expiryDate, 'inbound-email', parsed.clientGstin)
    if (!recorded) return { status: 'skipped', reason: 'duplicate', poNumber, draftId: String(draft._id) }
    await notify(org.settings, `PO expiry changed — ${clientName} (${poNumber})`, [
      `${who} re-sent PO ${poNumber} (${clientName}, run "${runLabel}") with a new expiry date. MFlow has recorded it.`,
      'What changed:', ...delta,
      recorded.newTarget
        ? `Ship date moved by the same number of days, to ${fmtDate(recorded.newTarget)}. Nothing else changed: same items, quantities and prices.`
        : recorded.held
          ? `Ship date NOT moved, because ${recorded.held}. Check this PO and move it by hand if the extension is right.`
          : `Ship date unchanged. Nothing else changed: same items, quantities and prices.`,
    ], link)
    return { status: 'revised', reason: 'expiry_changed', poNumber, draftId: String(draft._id) }
  }

  // INTENT. Subject first; only pull the body when the subject is silent.
  let announced = mentionsRevision(subject)
  if (!announced) {
    const fetchText = deps.fetchText ?? fetchInboundEmailText
    try { announced = mentionsRevision(await fetchText(evt.emailId, apiKey)) }
    catch (e) { console.error('[inbound-po] body fetch failed; treating as un-announced', e) }
  }

  if (!announced) {
    try {
      await emitFlag({
        orgId: org.orgId, type: 'po_revision_unannounced', source: 'po_ingestion', severity: 'warning',
        audience: ['plant_manager', 'ops_manager'],
        message: `${poNumber} was re-sent with DIFFERENT quantities but the email never says it is an amendment. Nothing was changed — check whether this is a revision.`,
        payload: { poNumber, poDraftId: String(draft._id), diff: lineDiff },
        createdBy: 'inbound-email',
      })
    } catch (e) { console.error('[inbound-po] unannounced-revision flag failed', e) }
    await notify(org.settings, `PO re-sent with different quantities — is this a revision? (${poNumber})`, [
      `A PO forwarded by ${who} ("${subject}") carries PO number ${poNumber}, which MFlow already holds as run "${runLabel}" (status: ${status}) — but the document does NOT match what we hold, and nothing in the email says it is an amendment or revision.`,
      'What is different:', ...delta,
      'NOTHING was changed. If this is a revision, open the order and apply it; if the client sent it by mistake, ignore this.',
    ], link)
    return { status: 'revision_review', reason: 'unannounced_change', poNumber, draftId: String(draft._id) }
  }

  const applied = await applyPoRevision(org.orgId, draft, { ...revised, fileUrl: await fileUrl() }, 'inbound-email')

  if (!applied.ok) {
    if (applied.reason === 'dispatch_history') {
      await notify(org.settings, `PO revision could NOT be applied — already shipped (${poNumber})`, [
        `${who} forwarded a revision of PO ${poNumber} (${clientName}), but part of run "${runLabel}" has already been dispatched and invoiced, so MFlow did NOT change it.`,
        'What the client changed:', ...delta,
        'Rewriting the order now would leave the invoice disagreeing with the order the customer’s GRN matches. Settle it as a credit note, a short-close, or a top-up shipment.',
      ], link)
      return { status: 'revision_review', reason: 'dispatch_history', poNumber, draftId: String(draft._id) }
    }
    if (applied.reason === 'run_not_revisable') {
      await notify(org.settings, `PO revision could NOT be applied — order is closed (${poNumber})`, [
        `${who} forwarded a revision of PO ${poNumber} (${clientName}), but run "${runLabel}" is ${status}, so MFlow did NOT change it.`,
        'What the client changed:', ...delta,
        'Enter it as a new order if the client still expects these goods.',
      ], link)
      return { status: 'revision_review', reason: 'run_not_revisable', poNumber, draftId: String(draft._id) }
    }
    // no_changes — the pre-check above already covered this; kept for completeness.
    return { status: 'skipped', reason: 'duplicate', poNumber, draftId: String(draft._id) }
  }

  const body: string[] = [
    `${who} forwarded a revision of PO ${poNumber} (${clientName}, run "${runLabel}"). It has been applied.`,
    'What changed:', ...delta,
  ]
  if (applied.mode === 'jobs') {
    body.push(`Production was already running: ${applied.jobsUpdated} job(s) re-targeted${applied.jobsCreated ? `, ${applied.jobsCreated} new job(s) created` : ''}${applied.jobsCancelled ? `, ${applied.jobsCancelled} job(s) cancelled` : ''}. Open floor tasks now show the revised targets.`)
  } else {
    body.push('No production had started, so only the order was updated — nothing on the floor changed.')
  }
  if (dateDiff.dispatchMoved) {
    body.push(applied.datesApplied
      ? 'The delivery date on the order has been updated.'
      : 'MFlow has NOT moved the delivery date on the order — that reschedules every job on it, so open the order and set it if the new date is right.')
  }
  for (const o of applied.overproduced) {
    body.push(`⚠ ${o.clientSku} is already packed at ${o.packedUnits} units but the revision orders only ${o.newTarget} — ${o.packedUnits - o.newTarget} units now have no order behind them.`)
  }
  if (applied.stalePriceSkus.length) {
    body.push(`⚠ The price changed on ${applied.stalePriceSkus.join(', ')}, but finished stock or a challan was already costed at the OLD price — that copy does not update. Check what has been billed.`)
  }
  for (const h of applied.held) {
    body.push(`⚠ ${h.clientSku} could not be applied automatically (${h.reason}${h.detail ? `: ${h.detail}` : ''}) — finish it by hand.`)
  }

  await notify(org.settings, `PO revision applied — ${clientName} (${poNumber})`, body, link)
  return { status: 'revised', reason: applied.mode === 'jobs' ? 'applied_to_jobs' : 'applied_to_draft', poNumber, draftId: String(draft._id) }
}
