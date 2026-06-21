import Organization from '../models/Organization'

// An org is in pilot mode until a plant manager flips it live (admin "Go live"). While piloting,
// every row a user creates is test data — auto-tagged isTest so the admin purge can sweep it.
// Mirrors the isTest logic already inlined on job/PO-line creation (routes/jobs.ts, routes/po.ts).
export async function isPilotMode(orgId: string): Promise<boolean> {
  const org = await Organization.findOne({ slug: orgId })
  return (org?.get('settings')?.mode ?? 'pilot') === 'pilot'
}
