import PoLineSkip from '../models/PoLineSkip'
import { poKey } from './dispatchOps'

// Will-not-ship lines (models/PoLineSkip). skipKey: one line of one PO.
export const skipKey = (poNumber: string, clientGstin: string, clientSku: string) => `${poKey(poNumber, clientGstin)}|${clientSku}`

/** The will-not-ship lines among these POs, as skipKeys. */
export async function loadSkips(orgId: string, pos: { poNumber: string; clientGstin: string }[]): Promise<Set<string>> {
  if (!pos.length) return new Set()
  const rows = await PoLineSkip.find({ orgId, poNumber: { $in: [...new Set(pos.map(p => p.poNumber))] } }).select('poNumber clientGstin clientSku').lean() as any[]
  return new Set(rows.map(r => skipKey(r.poNumber, r.clientGstin, r.clientSku)))
}

export async function setSkip(orgId: string, uid: string, poNumber: string, clientGstin: string, clientSku: string, on: boolean): Promise<void> {
  const key = { orgId, poNumber, clientGstin, clientSku }
  if (on) await PoLineSkip.updateOne(key, { $setOnInsert: { ...key, by: uid } }, { upsert: true })
  else await PoLineSkip.deleteOne(key)
}

/** One PO's will-not-ship lines and when each was marked (the invoice screen greys them, with the date). */
export async function skipDates(orgId: string, poNumber: string, clientGstin: string): Promise<Map<string, Date>> {
  const rows = await PoLineSkip.find({ orgId, poNumber, clientGstin }).select('clientSku createdAt').lean() as any[]
  return new Map(rows.map(r => [r.clientSku as string, r.createdAt as Date]))
}
