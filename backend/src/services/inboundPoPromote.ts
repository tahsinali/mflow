import Organization from '../models/Organization'
import PoDraft from '../models/PoDraft'
import { createJobsFromDraft } from './poCreate'
import { sendResendEmail, resolvePoRecipients, esc } from './email'

// Promotes buffered inbound-email PO runs whose grouping window (bufferUntil) has closed. For each run
// it attempts the SAME job-creation path a manager's "Create" uses (createJobsFromDraft), so behaviour
// is identical. The outcome is ALWAYS reported by email — the whole point of the feature is that a run
// never silently succeeds or fails:
//   • all SKUs confirmed + a delivery date  → jobs created            → "created" email
//   • a line rides an unconfirmed (LLM) SKU → held in `review`        → "confirm these SKUs" email
//   • no delivery date could be read        → held in `review`        → "set a delivery date" email
//   • anything unexpected                   → held in `review`        → "review manually" email
// Held runs move to `review` (not left `buffering`) so a human owns them and the sweep won't re-touch
// them. Each email says WHAT was received and HOW to unblock, deep-linked to the editable draft.

export type PromoteResult = 'created' | 'held_unconfirmed' | 'held_no_date' | 'held_mergeable_sibling' | 'error'
export interface PromoteOutcome { draftId: string; poNumber?: string; result: PromoteResult; created?: number }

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
export async function promoteBufferedPos(orgId: string, now: Date = new Date()): Promise<{ promoted: number; outcomes: PromoteOutcome[] }> {
  const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
  const settings = org?.settings
  const drafts = await PoDraft.find({ orgId, status: 'buffering', bufferUntil: { $lte: now } })
  const outcomes: PromoteOutcome[] = []

  for (const draft of drafts) {
    const draftId = String(draft._id)
    const poNumber = draft.get('poNumber') as string | undefined
    const clientName = (draft.get('clientName') as string) || 'client'
    const pos = memberPoNumbers(draft)
    const received = `Received ${pos.length} PO${pos.length === 1 ? '' : 's'} from ${clientName} for delivery ${fmtDate(draft.get('dispatchTargetDate') as Date)}${pos.length ? `: ${pos.join(', ')}` : ''}.`

    try {
      const r = await createJobsFromDraft(orgId, draft, 'inbound-email')
      if (r.ok) {
        const target = fmtDate(draft.get('dispatchTargetDate') as Date)
        await notify(settings, `PO run created — ${clientName} (${r.created} job${r.created === 1 ? '' : 's'})`, [
          received,
          `Created ${r.created} production job${r.created === 1 ? '' : 's'}, scheduled for delivery on ${target}.`,
          `Please verify the delivery date (${target}) is correct — it was read automatically from the PDF and the whole production schedule is built backward from it. If it is wrong, open the PO and edit the date.`,
        ], draftId)
        outcomes.push({ draftId, poNumber, result: 'created', created: r.created })
        continue
      }
      // Hold for a human. Move out of buffering so the sweep won't re-touch it.
      draft.set({ status: 'review', bufferUntil: null })
      await draft.save()
      if (r.reason === 'unconfirmed_skus') {
        const list = r.skus.map(s => `• ${s.productLabel} (${s.clientSku})`).join('\n')
        await notify(settings, `PO run needs attention — unmapped SKUs (${clientName})`, [
          received,
          'Jobs were NOT created because these SKUs are not confirmed yet (MFlow will not guess a new SKU into a live job):',
          list,
          'To unblock: open the draft, confirm each SKU’s product mapping (variety / mode / pack), then Create.',
        ], draftId)
        outcomes.push({ draftId, poNumber, result: 'held_unconfirmed' })
      } else if (r.reason === 'mergeable_sibling') {
        const list = r.siblings.map(s => `• ${s.poNumber || '(no PO#)'} (${s.status})`).join('\n')
        await notify(settings, `PO run needs attention — another open PO, same client + day (${clientName})`, [
          received,
          'Jobs were NOT created because another open Sales Order from the same client has the same delivery day — likely meant to be produced together:',
          list,
          'To unblock: open the draft and either "Merge existing Sales Orders…" to combine them into one run, or Create anyway to keep them separate.',
        ], draftId)
        outcomes.push({ draftId, poNumber, result: 'held_mergeable_sibling' })
      } else {
        await notify(settings, `PO run needs attention — no delivery date (${clientName})`, [
          received,
          'Jobs were NOT created because no delivery/dispatch date is set (the whole schedule is built backward from it).',
          'To unblock: open the draft, set the delivery date, then Create.',
        ], draftId)
        outcomes.push({ draftId, poNumber, result: 'held_no_date' })
      }
    } catch (err) {
      console.error('[inbound-po promote] draft failed', { orgId, draftId }, err)
      // Don't leave it stuck buffering — hand it to a human.
      try { draft.set({ status: 'review', bufferUntil: null }); await draft.save() } catch { /* best-effort */ }
      await notify(settings, `PO run needs attention — could not create jobs (${clientName})`, [
        received,
        'Jobs could not be created automatically because of an unexpected error.',
        'To unblock: open the draft, check the lines and dates, and Create — or contact support if it keeps failing.',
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
