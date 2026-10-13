import { Request, Response, NextFunction } from 'express'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { primaryRole } from '../services/roles'

if (!getApps().length) {
  initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID, databaseURL: process.env.FIREBASE_DATABASE_URL })
}

// Derive locals from a decoded token's claims. Old single-role tokens (only `role`)
// still work until they refresh; new tokens carry `roles[]`.
export function makeLocals(claims: { roles?: string[]; role?: string; orgId?: string; displayName?: string }) {
  const roles = claims.roles ?? (claims.role ? [claims.role] : [])
  return { roles, role: primaryRole(roles), orgId: claims.orgId, displayName: claims.displayName || '' }
}

// Membership gate: passes if `role` is any of the caller's roles.
export const hasRole = (res: Response, role: string): boolean =>
  (res.locals.roles as string[]).includes(role)

// Money surface: plant_manager or the dedicated books role. Use for every ANALYTICS ₹ view/route —
// reports, P&L, bank, payroll. Knowing the size of the business is a different question from doing
// the work, and it stays narrow.
export const hasMoneyAccess = (res: Response): boolean =>
  hasRole(res, 'plant_manager') || hasRole(res, 'accountant')

// Money inside a WORKFLOW — dispatch, invoicing, purchasing: screens where the number is part of
// doing the job rather than a view of how the business is doing. You cannot raise a tax invoice
// without seeing the price, and hiding the value of what you are shipping from the person shipping it
// only produces a second, unofficial spreadsheet. (Tahsin, 2026-10-13: supervisors get ₹ in
// workflows; analytics stays restricted.)
export const hasWorkflowMoneyAccess = (res: Response): boolean =>
  hasMoneyAccess(res) || hasRole(res, 'ops_manager') || hasRole(res, 'supervisor')

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.split('Bearer ')[1]
  if (!token) {
    res.status(401).json({ error: 'No token' })
    return
  }
  try {
    const decoded = await getAuth().verifyIdToken(token)
    const locals = makeLocals(decoded as any)
    res.locals.uid = decoded.uid
    res.locals.roles = locals.roles
    res.locals.role = locals.role
    res.locals.orgId = locals.orgId
    res.locals.displayName = locals.displayName
    next()
  } catch {
    res.status(401).json({ error: 'Invalid token' })
  }
}
