import { Request, Response, NextFunction } from 'express'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'

if (!getApps().length) {
  initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID, databaseURL: process.env.FIREBASE_DATABASE_URL })
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.split('Bearer ')[1]
  if (!token) {
    res.status(401).json({ error: 'No token' })
    return
  }
  try {
    const decoded = await getAuth().verifyIdToken(token)
    res.locals.uid = decoded.uid
    res.locals.role = decoded.role
    res.locals.orgId = decoded.orgId
    res.locals.displayName = decoded.displayName || ''
    next()
  } catch {
    res.status(401).json({ error: 'Invalid token' })
  }
}
