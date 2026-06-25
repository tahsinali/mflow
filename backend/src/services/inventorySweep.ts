import SystemFlag from '../models/SystemFlag'
import Organization from '../models/Organization'
import { scanInventory, ItemStatus, STOCK_ALARM_AUDIENCE } from './availability'
import { syncBlockedTaskFlags } from './taskBlocked'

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
  }
  // Same cadence: raise/resolve per-task block alarms for the floor.
  await syncBlockedTaskFlags(orgId)
  return { raised, resolved }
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
