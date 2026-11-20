import Organization from '../models/Organization'
import PoDraft from '../models/PoDraft'
import { unconfirmedSkusFor } from './poCreate'
import { sendResendEmail, resolvePoRecipients, esc } from './email'

// Settles buffered inbound-email PO runs whose grouping window (bufferUntil) has closed. Jobs are NOT
// created any more (decided 2026-10-15: production jobs are no longer used — dispatch, invoicing, demand
// reports and the Task Planner all read `review` Sales Orders directly; the manual Create was removed 2026-10-18).
// The window itself stays: it still groups same-client, same-day POs into ONE run.
// The outcome is ALWAYS reported by email, so a PO never arrives silently:
//   • all SKUs confirmed + a delivery date  → `review` → "PO received" email (check the date)
//   • a line rides an unconfirmed (LLM) SKU → `review` → "confirm these SKUs" email
//   • no delivery date could be read        → `review` → "set a delivery date" email
//   • anything unexpected                   → `review` → "review manually" email
// Every run leaves `buffering` so the sweep never re-touches it.

export type PromoteResult = 'received' | 'held_unconfirmed' | 'held_no_date' | 'error'
export interface PromoteOutcome { draftId: string; poNumber?: string; result: PromoteResult }

const appBase = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')

function fmtDate(d: Date | null | undefined): string {
  if (!d) return 'an unspecified date'
  return new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' })
}

async function notify(settings: any, subject: string, lines: string[], draftId: string): Promise<void> {
  const to = resolvePoRecipients(settings)
  if (!to.length) return
  const url = `${appBase()}/po/review/${draftId}`
  const html = `<div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;color:#111">`
    + lines.map(l => `<p style="font-size:14px;margin:6px 0">${esc(l)}</p>`).join('')
    + `<p style="font-size:13px;margin-top:12px"><a href="${url}" style="color:#2563eb">Open the PO in MFlow →</a></p></div>`
  await sendResendEmail(to, subject, html, lines.join('\n') + `\n\n${url}`)
}

function memberPoNumbers(draft: any): string[] {
  return ((draft.get('sourcePos') as any[]) ?? []).map(s => s.poNumber).filter(Boolean)
}

// Promote every past-window buffering run for ONE org. `now` is injectable for deterministic tests.
// onlyDraftId: settle just that one (the intake settles each PO as it lands, 2026-11-20). Each draft is CLAIMED first
// (buffering → review in one step), so two runs at once never settle — and email — the same PO twice.
export async function promoteBufferedPos(orgId: string, now: Date = new Date(), onlyDraftId?: string): Promise<{ promoted: number; outcomes: PromoteOutcome[] }> {
  const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
  const settings = org?.settings
  const candidates = await PoDraft.find({ orgId, status: 'buffering', bufferUntil: { $lte: now }, ...(onlyDraftId ? { _id: onlyDraftId } : {}) }).select('_id')
  const outcomes: PromoteOutcome[] = []

  for (const c of candidates) {
    const draft = await PoDraft.findOneAndUpdate({ _id: c._id, status: 'buffering' }, { $set: { status: 'review', bufferUntil: null } }, { new: true })
    if (!draft) continue   // another run settled it
    const draftId = String(draft._id)
    const poNumber = draft.get('poNumber') as string | undefined
    const clientName = (draft.get('clientName') as string) || 'client'
    const pos = memberPoNumbers(draft)
    const received = `Received PO ${pos.join(', ') || poNumber || ''} from ${clientName} for delivery ${fmtDate(draft.get('dispatchTargetDate') as Date)}.`

    try {
      const unconfirmed = await unconfirmedSkusFor(orgId, draft.get('clientGstin') as string | undefined, (draft.get('lines') as any[]) ?? [])
      const target = draft.get('dispatchTargetDate') as Date | undefined
      if (unconfirmed.length) {
        const list = unconfirmed.map(s => `• ${s.productLabel} (${s.clientSku})`).join('\n')
        await notify(settings, `PO needs attention — unmapped SKUs (${clientName})`, [
          received,
          'These SKUs are new and need confirming (product, material, pack size) before they can be planned:',
          list,
          'To fix: open the Sales Order and confirm each SKU in the SKU Catalog.',
        ], draftId)
        outcomes.push({ draftId, poNumber, result: 'held_unconfirmed' })
      } else if (!target) {
        await notify(settings, `PO needs attention — no delivery date (${clientName})`, [
          received,
          'No delivery/dispatch date could be read from the PO, so it has no dispatch target.',
          'To fix: open the Sales Order and set the delivery date.',
        ], draftId)
        outcomes.push({ draftId, poNumber, result: 'held_no_date' })
      } else {
        await notify(settings, `PO received — ${clientName} (due ${fmtDate(target)})`, [
          received,
          `Please verify the delivery date (${fmtDate(target)}) is correct — it was read automatically from the PDF and is the dispatch target everywhere. If it is wrong, open the Sales Order and edit the date.`,
        ], draftId)
        outcomes.push({ draftId, poNumber, result: 'received' })
      }
    } catch (err) {
      console.error('[inbound-po promote] draft failed', { orgId, draftId }, err)
      // Don't leave it stuck buffering — hand it to a human.
      try { draft.set({ status: 'review', bufferUntil: null }); await draft.save() } catch { /* best-effort */ }
      await notify(settings, `PO needs attention — could not be processed (${clientName})`, [
        received,
        'This PO could not be settled automatically because of an unexpected error.',
        'To fix: open the Sales Order and check its lines and dates — or contact support if it keeps failing.',
      ], draftId).catch(e => console.error('[inbound-po promote] notify failed', e))
      outcomes.push({ draftId, poNumber, result: 'error' })
    }
  }
  return { promoted: outcomes.length, outcomes }
}

// Cron entry point: promote past-window runs for every inbound-PO-enabled org.
export async function promoteBufferedPosAllOrgs(now: Date = new Date()): Promise<Record<string, { promoted: number }>> {
  const orgs = await Organization.find({ 'settings.inboundPo.enabled': true }).select('slug').lean() as any[]
  const out: Record<string, { promoted: number }> = {}
  for (const o of orgs) {
    try {
      const r = await promoteBufferedPos(o.slug, now)
      out[o.slug] = { promoted: r.promoted }
    } catch (err) {
      console.error('[inbound-po promote] org failed', o.slug, err)
      out[o.slug] = { promoted: 0 }
    }
  }
  return out
}
