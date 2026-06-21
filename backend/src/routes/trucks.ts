import { Router } from 'express'
import Truck from '../models/Truck'
import { requireAuth, hasRole } from '../middleware/auth'
import { isPilotMode } from '../services/orgMode'

const router = Router()
const CAN_ADD = ['packer', 'dispatcher', 'supervisor', 'ops_manager', 'plant_manager']

// List active trucks (any authenticated user — used for the dispatch dropdown)
router.get('/', requireAuth, async (req, res) => {
  const trucks = await Truck.find({ orgId: res.locals.orgId, isActive: { $ne: false } }).sort({ plate: 1 })
  res.json(trucks)
})

// Add a truck (auto-saved when entered new at dispatch)
router.post('/', requireAuth, async (req, res) => {
  if (!CAN_ADD.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const body = (req.body ?? {}) as Record<string, unknown>
  const plate = typeof body.plate === 'string' ? body.plate.trim() : ''
  const insuranceNo = typeof body.insuranceNo === 'string' ? body.insuranceNo.trim() : ''
  if (!plate) return res.status(400).json({ error: 'invalid_value' })
  try {
    const truck = await Truck.create({ orgId: res.locals.orgId, plate, insuranceNo, createdBy: res.locals.uid, isTest: await isPilotMode(res.locals.orgId) })
    res.json(truck)
  } catch (err) {
    console.error('[truck create]', err)
    res.status(400).json({ error: 'truck_create_failed' })
  }
})

export default router
