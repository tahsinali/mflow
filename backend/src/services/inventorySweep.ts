import SystemFlag from '../models/SystemFlag'
import Organization from '../models/Organization'
import { scanInventory, ItemStatus, STOCK_ALARM_AUDIENCE } from './availability'
import { syncBlockedTaskFlags } from './taskBlocked'
import { resolveAgedFlags } from './flags'

// Procurement shortage sweep: turns scanInventory's per-item status into persisted, self-resolving
// `low_stock` SystemFlags (one open flag per material/variety, deduped by payload.kind+refId). Owns
// only flags it raised (source 'inventory_sweep'), so manual flag-low rows are never touched.

const SOURCE = 'inventory_sweep'

function reasonText(it: ItemStatus): string {
  const parts: string[] = []
  if (it.reactiveShort) parts.push('below reorder level')
  if (it.projectedShort) parts.push('short for committed orders')
  return parts.join(' + ')
}

export async function runInventorySweep(orgId: string): Promise<{ raised: number; resolved: number }> {
  const items = await scanInventory(orgId)
  let raised = 0
  let resolved = 0
  for (const it of items) {
    const short = it.reactiveShort || it.projectedShort
    const existing = await SystemFlag.findOne({
      orgId, type: 'low_stock', status: 'open', source: SOURCE,
      'payload.kind': it.kind, 'payload.refId': it.refId,
    })
    if (short) {
      const message = `Low stock: ${it.name} (${reasonText(it)}) — ${Math.round(it.onHand)} on hand`
      const payload = { kind: it.kind, refId: it.refId, onHand: it.onHand, reactiveShort: it.reactiveShort, projectedShort: it.projectedShort }
      if (existing) {
        existing.set('message', message)
        existing.set('payload', payload)
        await existing.save()
      } else {
        await SystemFlag.create({
          orgId, type: 'low_stock', severity: 'warning', source: SOURCE,
          audience: STOCK_ALARM_AUDIENCE, message, payload, createdBy: 'system',
        })
        raised++
      }
    } else if (existing) {
      existing.set('status', 'resolved')
      existing.set('resolvedBy', 'system')
      existing.set('resolvedAt', new Date())
      await existing.save()
      resolved++
    }

    // Negative on-hand = over-draw (consumed more than recorded). Soft-block model lets this happen;
    // flag it for reconciliation. Same idempotent lifecycle as low_stock, distinct flag type.
    const negExisting = await SystemFlag.findOne({
      orgId, type: 'negative_stock', status: 'open', source: SOURCE,
      'payload.kind': it.kind, 'payload.refId': it.refId,
    })
    if (it.onHand < 0) {
      const negMsg = `Negative stock: ${it.name} at ${Math.round(it.onHand)} on hand — reconcile (over-drawn)`
      const negPayload = { kind: it.kind, refId: it.refId, onHand: it.onHand }
      if (negExisting) {
        negExisting.set('message', negMsg); negExisting.set('payload', negPayload); await negExisting.save()
      } else {
        await SystemFlag.create({
          orgId, type: 'negative_stock', severity: 'warning', source: SOURCE,
          audience: STOCK_ALARM_AUDIENCE, message: negMsg, payload: negPayload, createdBy: 'system',
        })
        raised++
      }
    } else if (negExisting) {
      negExisting.set('status', 'resolved'); negExisting.set('resolvedBy', 'system'); negExisting.set('resolvedAt', new Date())
      await negExisting.save()
      resolved++
    }
  }
  // Same cadence: raise/resolve per-task block alarms for the floor.
  await syncBlockedTaskFlags(orgId)
  // Retention: age out stale open alarms (non-critical, older than the window) so the board doesn't
  // grow unbounded. Resolved not deleted — traceability still sees them.
  const agedOut = await resolveAgedFlags(orgId)
  return { raised, resolved: resolved + agedOut }
}

// Cron entry point: sweep every org (Cloud Scheduler / daily interval).
export async function runInventorySweepAllOrgs(): Promise<{ orgs: number; raised: number; resolved: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let raised = 0
  let resolved = 0
  for (const o of orgs) {
    try {
      const r = await runInventorySweep(o.slug as string)
      raised += r.raised
      resolved += r.resolved
    } catch (e) {
      console.error('[inventory sweep]', o.slug, e)
    }
  }
  return { orgs: orgs.length, raised, resolved }
}
