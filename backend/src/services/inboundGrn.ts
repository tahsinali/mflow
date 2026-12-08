import Organization from '../models/Organization'
import { pdfHash } from './poDedup'
import { parseGrnPdf, type ParsedGrn } from './grnParse'
import { parseGrnXlsx, parseGrnXlsxPerPo, partFileHash } from './grnParseXlsx'
import { resolveGrnToPo, parenPoRef, type GrnResolution } from './grnMatch'
import type { AutoDispatch } from './grnDispatchRecognition'
import { commitGrn } from './grnReceipt'
import { podInvoicesFromNames, applyPodInvoices } from './podInvoices'
import { fileGrnDocument } from './grnDocument'
import { saveGrnFile } from './grnFileStore'
import { poDispatchedSkus, grnSkuOverlap } from './dispatchAttribution'
import { checkGrnSkus } from './grnSkuValidate'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { fetchInboundPdfBase64, fetchInboundXlsxBase64, fetchInboundEmailText, fetchInboundZipNames, senderAllowed, extractEmail, FORWARDING_CONFIRMATION_SENDER, forwardingRequester } from './resendInbound'
import { sendResendEmail, resolvePoRecipients, esc } from './email'

// Orchestrates one inbound `email.received` event into a GRN. The webhook route has already verified
// the Svix signature (proving the request is really from Resend); everything here is trust + parse +
// file. The PDF parse and PO match REUSE the same services the manual GRN page uses, so an auto-filed
// GRN goes through identical reconciliation / HACCP logic — no parallel commit path to drift.

// The event fields we consume (a subset of Resend's data payload).
export interface InboundEmailEvent { emailId: string; from: string; to: string[]; subject?: string }

// 'billed': counted on B2B Billing (GrnDocument) but not attached to any PO — the PO isn't in MFlow. No email (spec
// 2026-10-08 D6): the missing PO is visible on the billing page as "PO not in system".
export type InboundGrnStatus = 'committed' | 'billed' | 'review' | 'skipped' | 'rejected' | 'ignored' | 'error'
export interface InboundGrnOutcome { status: InboundGrnStatus; reason: string; poNumber?: string }

// Strip plus-addressing (`grn+foo@x` → `grn@x`) and lower-case, so a tagged address still maps to
// the org that owns the base mailbox.
function normalizeRecipient(addr: string): string {
  const e = extractEmail(addr)
  const at = e.indexOf('@')
  if (at < 0) return e
  const local = e.slice(0, at).split('+')[0]
  return `${local}${e.slice(at)}`
}

// Find the (enabled) org whose inbound GRN address matches any recipient of this email. Returns the
// org slug (== orgId) + its inboundGrn settings, or null when no org claims the address.
export async function resolveInboundOrg(
  recipients: string[],
): Promise<{ orgId: string; inbound: { allowedSenders: string[]; xlsxSenders: string[] }; settings: any } | null> {
  const wanted = new Set(recipients.map(normalizeRecipient).filter(Boolean))
  if (!wanted.size) return null
  const orgs = await Organization.find({ 'settings.inboundGrn.enabled': true }).select('slug settings').lean() as any[]
  for (const o of orgs) {
    const addr = normalizeRecipient(String(o?.settings?.inboundGrn?.address ?? ''))
    if (addr && wanted.has(addr)) {
      return {
        orgId: o.slug,
        inbound: {
          allowedSenders: o.settings.inboundGrn.allowedSenders ?? [],
          xlsxSenders: o.settings.inboundGrn.xlsxSenders ?? [],
        },
        settings: o.settings,
      }
    }
  }
  return null
}

// Is the parse trustworthy enough to auto-commit without a human? Requires a PO number, a client
// identifier, at least one line, every quantity a real number ≥ 0 and at least one received. Anything weaker
// routes to human review even when the PO matched.
//
// `requireClient` (default true) is the LLM-PDF safety net: a client name/GSTIN cross-checks that
// Claude read the right document. The mapped-column xlsx feed has no client fields (they aren't in
// the sheet) but is structurally exact and comes from an allowlisted sender, so it opts out — the
// exact PO match already scopes the GRN to a real dispatch, and any SKU mismatch surfaces loudly as a
// `not_received` reconciliation discrepancy rather than filing silently wrong.
export function parseConfident(parsed: ParsedGrn, requireClient = true): boolean {
  if (!parsed?.poNumber) return false
  if (requireClient && !parsed.client?.gstin && !parsed.client?.name) return false
  if (!parsed.lines?.length) return false
  // A 0 line is information, not a misread: Hyperpure's GRN lists every PO line, and one that wasn't delivered
  // reads 0. Every quantity must still be a real number ≥ 0, and something must have been received.
  return parsed.lines.every(l => Number.isFinite(l.receivedQty) && l.receivedQty >= 0) && parsed.lines.some(l => l.receivedQty > 0)
}

// PURE decision: given the PO-match result + the parse, what should happen? Duplicate ⇒ skip; a clean
// parse matched to exactly one PO ⇒ auto-commit; everything else (no PO, ambiguous, or a shaky
// parse) ⇒ send to a human. No IO — unit-tested directly.
export function decideInboundGrn(
  resolution: GrnResolution, parsed: ParsedGrn, requireClient = true,
): { action: 'commit' | 'review' | 'skip'; reason: string } {
  if (resolution.resolution === 'duplicate') return { action: 'skip', reason: 'duplicate' }
  if (!parseConfident(parsed, requireClient)) return { action: 'review', reason: 'low_confidence' }
  if (resolution.resolution === 'matched') return { action: 'commit', reason: 'matched' }
  return { action: 'review', reason: resolution.resolution }   // no_po | ambiguous
}

const appBase = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')

// Best-effort operator notification (auto-filed confirmations + "needs a human" handoffs). Reuses the
// org's PO notify recipients (the configured System Admin distro); silent when none / no API key
// (sendResendEmail hard-returns).
async function notify(settings: any, subject: string, lines: string[]): Promise<void> {
  const to = resolvePoRecipients(settings)
  if (!to.length) return
  const html = `<div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;color:#111">`
    + lines.map(l => `<p style="font-size:14px;margin:6px 0">${esc(l)}</p>`).join('')
    + `<p style="font-size:13px;margin-top:12px"><a href="${appBase()}/upload-grn" style="color:#2563eb">Open GRN in MFlow →</a></p></div>`
  await sendResendEmail(to, subject, html, lines.join('\n') + `\n\n${appBase()}/upload-grn`)
}

// Dependency seam so tests can drive the orchestrator without network (Resend fetch + Claude parse).
export interface InboundGrnDeps {
  fetchPdf?: (emailId: string, apiKey: string) => Promise<{ filename: string; base64: string } | null>
  parsePdf?: (base64: string) => Promise<ParsedGrn>
  fetchXlsx?: (emailId: string, apiKey: string) => Promise<{ filename: string; base64: string } | null>
  saveFile?: (orgId: string, file: { filename: string; base64: string }) => Promise<string | null>
  parseXlsx?: (base64: string) => Promise<ParsedGrn>
  parseXlsxPerPo?: (base64: string) => Promise<ParsedGrn[]>
  fetchZipNames?: (emailId: string, apiKey: string) => Promise<string[]>
  fetchBody?: (emailId: string, apiKey: string) => Promise<string>
}

export async function processInboundGrn(
  evt: InboundEmailEvent, deps: InboundGrnDeps = {},
): Promise<InboundGrnOutcome> {
  const fetchPdf = deps.fetchPdf ?? fetchInboundPdfBase64
  const parsePdf = deps.parsePdf ?? parseGrnPdf
  const fetchXlsx = deps.fetchXlsx ?? fetchInboundXlsxBase64
  const parseXlsx = deps.parseXlsx ?? parseGrnXlsx
  const fetchBody = deps.fetchBody ?? fetchInboundEmailText
  // A caller that injects its own fetchers is a test: never write to real Storage from one unless it asks to.
  const saveFile = deps.saveFile ?? (deps.fetchPdf || deps.fetchXlsx ? async () => null : saveGrnFile)
  // A test that injects only parseXlsx keeps its one-PO behaviour; production splits a consolidated report by PO.
  const parseXlsxPerPo = deps.parseXlsxPerPo ?? (deps.parseXlsx ? async (b: string) => [await deps.parseXlsx!(b)] : parseGrnXlsxPerPo)
  // A test that fakes the Excel fetch gets no zip unless it fakes that too (never a live Resend call).
  const fetchZipNames = deps.fetchZipNames ?? (deps.fetchXlsx ? async () => [] : fetchInboundZipNames)

  const org = await resolveInboundOrg(evt.to ?? [])
  if (!org) return { status: 'ignored', reason: 'no_matching_org' }

  // Setting up a Gmail auto-forward to this inbox makes Google send a confirmation code HERE, from Google —
  // never on the allowlist, so it used to be rejected and the forward could never be activated (2026-10-07,
  // forwarding debit notes from shobhit@). Relay it to the mailbox that asked, but only if that mailbox is
  // itself allowlisted: forwarding is only useful from a trusted mailbox, and a code is never sent to a
  // stranger. Never filed as a GRN.
  if (extractEmail(evt.from) === FORWARDING_CONFIRMATION_SENDER) {
    const requester = forwardingRequester(evt.subject)
    const body = await fetchBody(evt.emailId, process.env.RESEND_API_KEY ?? '').catch(() => '')
    if (requester && senderAllowed(requester, org.inbound.allowedSenders)) {
      const text = body || '(The confirmation email had no readable body — re-send the confirmation from Gmail settings.)'
      await sendResendEmail([requester], 'Your Gmail forwarding confirmation for the MFlow inbox',
        `<div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:600px;color:#111"><p style="font-size:14px">Gmail sent this to the MFlow inbox to confirm forwarding from <b>${esc(requester)}</b>. Use the link or code below to finish setting up the forward.</p><pre style="white-space:pre-wrap;font-size:13px;background:#f5f5f5;padding:12px;border-radius:6px">${esc(text.slice(0, 4000))}</pre></div>`,
        `Gmail sent this to the MFlow inbox to confirm forwarding from ${requester}. Use the link or code below to finish setting up the forward.\n\n${text.slice(0, 4000)}`)
      return { status: 'skipped', reason: 'forwarding_confirmation_relayed' }
    }
    await notify(org.settings, 'Gmail forwarding request from a mailbox not on the allowlist', [
      `Someone tried to set up auto-forwarding to the MFlow GRN inbox from ${requester ?? 'an unknown mailbox'}. Gmail's confirmation code was NOT passed on, because that mailbox is not an allowed sender.`,
      'If the forward is legitimate, add the mailbox under System Admin → Inbound GRN, then re-send the confirmation from that mailbox\'s Gmail forwarding settings.',
    ])
    return { status: 'rejected', reason: 'forwarding_confirmation_not_allowlisted' }
  }

  // Signature proves it's really Resend; the allowlist proves we trust THIS sender.
  if (!senderAllowed(evt.from, org.inbound.allowedSenders)) {
    await notify(org.settings, 'GRN email from an un-allowlisted sender', [
      `An email with subject "${evt.subject ?? '(no subject)'}" arrived from ${extractEmail(evt.from)} but that sender is not on the inbound GRN allowlist, so it was NOT filed.`,
      'Add the sender under System Admin → Inbound GRN if it is legitimate, or upload the GRN manually.',
    ])
    return { status: 'rejected', reason: 'sender_not_allowed' }
  }

  const apiKey = process.env.RESEND_API_KEY ?? ''

  // Everything past here can throw on bad input or a flaky dependency (unreadable/corrupt attachment,
  // Claude/Resend/DB error). Catch it so a GRN is NEVER silently dropped: email ops once, then ack
  // gracefully (status 'error') so Resend doesn't retry-storm the same failing message. This mirrors
  // the other "needs a human" handoffs — someone files it manually from the GRN page.
  try {
    // Route by the attachment that's ACTUALLY present, not by sender. Client GRNs reach us via an
    // auto-forward (clients don't email our inbound address directly), so evt.from is always our own
    // forwarding address and a per-sender xlsx gate can never match the real originator. An Excel sheet ⇒
    // the mapped-column parser; otherwise a PDF ⇒ Claude. fetchXlsx returns null when no spreadsheet is
    // attached, so PDF-only emails fall straight through. (xlsxSenders is retained in settings but no
    // longer gates — the file type is directly observable and more reliable than a forwarded From.)
    let file = await fetchXlsx(evt.emailId, apiKey)
    let parse = parseXlsx
    let usedXlsx = !!file
    if (!file) {
      file = await fetchPdf(evt.emailId, apiKey)
      parse = parsePdf
      usedXlsx = false
    }
    if (!file) {
      await notify(org.settings, 'GRN email had no attachment to file', [
        `An email from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") had no PDF or Excel attachment, so nothing was filed.`,
        'If the GRN is a link or is inline in the email body rather than an attached file, download it and upload it on the GRN page.',
      ])
      return { status: 'error', reason: 'no_pdf' }
    }

    // Keep a copy so the GRN screens can open the original (kept 30 days — grnFileStore). Best-effort: null on failure.
    const ext = usedXlsx ? '.xlsx' : '.pdf'
    const fileUrl = await saveFile(org.orgId, { ...file, filename: /\.(pdf|xlsx?)$/i.test(file.filename) ? file.filename : `${file.filename || 'grn'}${ext}` })

    // One email can carry several GRNs: Hyperpure's consolidated Excel covers every PO it received that day. Split it
    // by PO and file each as its own GRN (a per-PO file hash keeps re-forwards idempotent). Their zip names each
    // delivery's invoice (`<PO>_<invoice>.pdf`) — the only place the email ties a PO to our invoice number.
    const parsedList = usedXlsx ? await parseXlsxPerPo(file.base64) : [await parse(file.base64)]
    const pods = usedXlsx ? podInvoicesFromNames(await fetchZipNames(evt.emailId, apiKey).catch(() => [])) : new Map<string, string[]>()
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)   // IST — the day the GRN email came in
    // Some clients name OUR PO only in the covering email (their GRN cites their own PO number). Best-effort:
    // mine a parenthesised PO ref from the email subject + body and let the matcher try it before the
    // document's PO number. A body-fetch hiccup must not sink the GRN — fall back to the attachment alone.
    const body = await fetchBody(evt.emailId, apiKey).catch(() => '')
    const priorityPoRef = parsedList.length === 1 ? parenPoRef(`${evt.subject ?? ''}\n${body}`) : null

    const fileOne = async (parsed: ParsedGrn, fileHash: string): Promise<InboundGrnOutcome> => {
      // A debit note that slipped past the subject discriminator (inboundDebitNote) must never be filed as a GRN.
      if (parsed.documentKind === 'debit_note') {
        await notify(org.settings, 'A debit note reached the GRN inbox — not filed', [
          `"${evt.subject ?? '(no subject)'}" from ${extractEmail(evt.from)} reads as a DEBIT NOTE, not a GRN, so it was NOT filed as a receipt.`,
          'Upload it on the Credit Notes page instead — a credit note must be raised against it.',
        ])
        return { status: 'review', reason: 'debit_note_not_grn' }
      }
      if (priorityPoRef) parsed.priorityPoRef = priorityPoRef
      const resolution = await resolveGrnToPo(org.orgId, parsed, fileHash)
      const decision = decideInboundGrn(resolution, parsed, !usedXlsx)

      // B2B Billing source of truth: file EVERY readable GRN first, whatever happens to the PO match below (spec
      // 2026-10-08). Dedup inside makes a re-forward harmless. Never fatal to the PO path.
      let billed = false
      try {
        const b = await fileGrnDocument({
          orgId: org.orgId, parsed, fileHash, fileUrl, source: 'inbound_email', sourceEmailId: evt.emailId,
          uploadedBy: 'inbound-email', uploadedByName: `Inbound: ${extractEmail(evt.from)}`,
          poNumber: resolution.resolution === 'matched' ? resolution.matchedPo!.poNumber : null,
          fallbackGstin: resolution.matchedPo?.clientGstin ?? null, fallbackClientName: resolution.matchedPo?.clientName ?? null,
        })
        billed = b.ok || b.error === 'duplicate'
      } catch (e) { console.error('[inbound-grn] billing file failed', e) }
      const billedNote = billed ? ['Its value is already counted on B2B Billing; this only attaches it to the PO for reconciliation.'] : []

      if (decision.action === 'skip') {
        return { status: 'skipped', reason: decision.reason }   // duplicate — already filed, stay quiet
      }

      if (decision.action === 'commit') {
        const po = resolution.matchedPo!
        // SKU-overlap guard: a matched PO whose dispatched SKUs share NOTHING with the GRN's lines is almost
        // certainly a wrong-PO/wrong-SKU (client cited the wrong PO, or the parse misread) — don't auto-file
        // a phantom-discrepancy GRN; hand it to a human instead.
        const overlap = grnSkuOverlap(parsed.lines.map(l => l.clientSku), await poDispatchedSkus(org.orgId, po.poNumber))
        if (!overlap.anyMatch) {
          await notify(org.settings, `GRN needs manual filing — SKUs not on ${po.poNumber}`, [
            `A GRN from ${extractEmail(evt.from)} matched PO ${po.poNumber}, but none of its SKUs (${overlap.unmatched.join(', ')}) were dispatched on that PO.`,
            'That usually means the client cited the wrong PO/SKU, or the parse misread the code — so it was NOT auto-filed. Please review and file it on the GRN page.',
            ...billedNote,
          ])
          return { status: 'review', reason: 'sku_mismatch', poNumber: po.poNumber }
        }
        // Known-SKU guard: every parsed SKU must be a real code for this client (ClientSkuMapping). A SKU
        // that isn't almost always means the LLM mis-read the code off the PDF (e.g. "783207"→"78LCL"),
        // which the overlap guard above misses (it passes on ANY one good SKU, and is skipped entirely when
        // the PO has no recorded dispatch). Don't auto-file a garbled code that would silently read
        // "not received" — hand it to a human, with a nearest-known hint. We never auto-correct GRN data.
        const known = await ClientSkuMapping.find({ orgId: org.orgId, clientGstin: po.clientGstin }).distinct('clientSku') as string[]
        const skuCheck = checkGrnSkus(parsed.lines, known)
        if (!skuCheck.ok) {
          await notify(org.settings, `GRN needs manual filing — unrecognised SKU on ${po.poNumber}`, [
            `A GRN from ${extractEmail(evt.from)} matched PO ${po.poNumber}, but ${skuCheck.unknown.length} of its item codes are not known SKUs for ${po.clientName ?? 'this client'}:`,
            skuCheck.unknown.map(u => `  • "${u.clientSku}"${u.suggestion ? ` — did you mean "${u.suggestion}"?` : ''}`).join('\n'),
            'This usually means the SKU code was mis-read from the document, so it was NOT auto-filed. Please review and file it on the GRN page.',
            ...billedNote,
          ])
          return { status: 'review', reason: 'sku_unknown', poNumber: po.poNumber }
        }
        const r = await commitGrn(org.orgId, po.poNumber, po.clientGstin, {
          uploadedBy: 'inbound-email', uploadedByName: `Inbound: ${extractEmail(evt.from)}`,
          fileHash, fileUrl, parsedPoNumber: parsed.poNumber ?? null, grnNumber: parsed.grnNumber ?? null, parsedInvoiceNos: parsed.invoiceNos ?? [], parsedLines: parsed.lines,
          source: 'inbound_email', sourceEmailFrom: extractEmail(evt.from), sourceEmailId: evt.emailId,
        }, false, { autoDispatch: true })
        if (!r.ok) {
          // A re-forward of an already-filed GRN (same numbers + same GRN number, different bytes) — don't
          // double-count. Never silently, though: this guard once dropped 21 genuine same-quantity deliveries
          // unseen, so say so — a human can file it with "add anyway" if it is a separate delivery.
          if (r.error === 'duplicate_content') {
            await notify(org.settings, `GRN skipped as a duplicate (${po.poNumber})`, [
              `A GRN${parsed.grnNumber ? ` (no. ${parsed.grnNumber})` : ''} from ${extractEmail(evt.from)} for PO ${po.poNumber} has the same lines as a GRN already filed on that PO, and the GRN numbers either match or could not be read, so it was not counted again.`,
              `Lines: ${parsed.lines.map(l => `${l.clientSku}×${l.receivedQty}`).join(', ')}.`,
              'If this is a separate delivery, upload it on the GRN page and tick "add anyway".',
              ...billedNote,
            ])
            return { status: 'skipped', reason: 'duplicate_content', poNumber: po.poNumber }
          }
          // Lost a race (committed between resolve and commit) or another guard fired → hand to a human.
          await notify(org.settings, `GRN email could not be auto-filed (${po.poNumber})`, [
            `A GRN from ${extractEmail(evt.from)} matched PO ${po.poNumber} but could not be filed automatically (${r.error}).`,
            'Please review and upload it on the GRN page.',
            ...billedNote,
          ])
          return { status: 'review', reason: r.error ?? 'commit_failed', poNumber: po.poNumber }
        }
        await notify(org.settings, `GRN auto-filed against ${po.poNumber}`, [
          `A GRN emailed by ${extractEmail(evt.from)} was parsed and filed automatically against PO ${po.poNumber} (${po.clientName ?? 'client'}).`,
          `Lines received: ${parsed.lines.map(l => `${l.clientSku}×${l.receivedQty}`).join(', ')}.`,
          ...autoDispatchNote(r.autoDispatch),
          'Open MFlow to review the reconciliation.',
        ])
        return { status: 'committed', reason: 'matched', poNumber: po.poNumber }
      }

      // The PO simply isn't in MFlow (or the GRN names none): the GRN is already counted on B2B Billing as
      // "PO not in system", so stay quiet (D6). Without a billing filing it still needs a human, as before.
      if (billed && (decision.reason === 'no_po' || (decision.reason === 'low_confidence' && !parsed.poNumber && !parsed.priorityPoRef))) {
        return { status: 'billed', reason: 'no_po' }
      }

      // review — no PO / ambiguous / low-confidence parse.
      const detail = decision.reason === 'no_po' ? 'no matching PO was found'
        : decision.reason === 'ambiguous' ? 'it matched more than one PO'
        : 'the parse was not confident enough to file automatically'
      await notify(org.settings, 'GRN email needs manual filing', [
        `A GRN from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") could not be auto-filed because ${detail}.`,
        parsed.poNumber ? `Parsed PO: ${parsed.poNumber}.` : 'No PO number was read from the document.',
        parsed.lines?.length ? `Parsed lines: ${parsed.lines.map(l => `${l.clientSku}×${l.receivedQty}`).join(', ')}.` : 'No lines were read.',
        'Please upload it on the GRN page.',
        ...billedNote,
      ])
      return { status: 'review', reason: decision.reason }
    }

    const outcomes: InboundGrnOutcome[] = []
    for (const parsed of parsedList) {
      if (usedXlsx) await applyPodInvoices(org.orgId, parsed, pods, today)
      const fileHash = parsedList.length > 1 ? partFileHash(pdfHash(file.base64), parsed.poNumber) : pdfHash(file.base64)
      outcomes.push(await fileOne(parsed, fileHash))
    }
    if (outcomes.length === 1) return outcomes[0]
    // Several POs: report the first that needs a person, else the first filed; the log line carries every outcome.
    const pick = outcomes.find(o => o.status === 'review' || o.status === 'error') ?? outcomes[0]
    return { ...pick, reason: `${outcomes.length} POs: ${outcomes.map(o => `${o.poNumber ?? '—'} ${o.status}`).join(', ')}` }
  } catch (err) {
    // Details stay server-side; the operator email is deliberately non-technical + actionable. The
    // failure-notify is itself best-effort so a mail hiccup can't mask the original error in the log.
    console.error('[inbound-grn] pipeline failed', { orgId: org.orgId, from: extractEmail(evt.from), emailId: evt.emailId }, err)
    await notify(org.settings, 'GRN email could not be processed — please file it manually', [
      `A GRN from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") could not be processed because of an unexpected error, so it was NOT filed automatically.`,
      'The attachment likely could not be read or parsed. Please open the original email and upload the GRN on the GRN page.',
    ]).catch(e => console.error('[inbound-grn] failure-notify failed', e))
    return { status: 'error', reason: 'exception' }
  }
}

// What the GRN filing did about a missing dispatch (grnDispatchRecognition.autoRecordDispatchFromGrn).
function autoDispatchNote(a: AutoDispatch | undefined): string[] {
  const out: string[] = []
  if (a?.recorded && a.lines?.length) out.push(`MFlow's dispatches didn't cover this GRN, so it recorded a dispatch of what the GRN lists: ${a.lines.map(l => `${l.clientSku}×${l.units}`).join(', ')}${a.closed ? ' — that completes the order, so the PO is now closed' : ''}.`)
  if (a?.overOrder?.length) out.push(`The GRN shows more than the PO ordered for ${a.overOrder.join(', ')} — dispatched only up to the order. Check the GRN.`)
  if (a?.notOnPo?.length) out.push(`Not on the PO, so not dispatched (no price to bill it at): ${a.notOnPo.join(', ')}.`)
  return out
}
