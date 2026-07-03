import { test, expect, vi } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import PoCloseout from './models/PoCloseout'

// Prove that a failure inside writeCloseoutsForRun does not abort the expiry sweep: the PO must still
// flip to expired and the promise must still resolve. Isolated in its own file (per vi.mock module
// scope) so the other closeout-hook tests keep exercising the real writeCloseoutsForRun.
const { closeoutMock } = vi.hoisted(() => ({ closeoutMock: vi.fn() }))
vi.mock('./services/poCloseout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/poCloseout')>()
  return { ...actual, writeCloseoutsForRun: closeoutMock }
})

// Import after the mock is registered.
import { sweepExpiredPos } from './services/poExpiry'

const ORG = 'test-closeout-resilience'

test('sweepExpiredPos still expires the PO and resolves when writeCloseoutsForRun throws', async () => {
  await connectDB()
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }),
    Task.deleteMany({ orgId: ORG }),
    PoCloseout.deleteMany({ orgId: ORG }),
  ])
  closeoutMock.mockRejectedValue(new Error('boom: simulated snapshot write failure'))

  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg',
    deliveryDeadline: new Date('2026-06-01'), status: 'pending', createdBy: 'seed',
  })
  const po = await PoDraft.create({
    orgId: ORG, poNumber: 'PO-RESIL', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed',
    status: 'created', createdJobIds: [job._id], poExpiryDate: new Date('2026-06-15'),
    sourcePos: [{ poNumber: 'PO-RESIL', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }],
  })

  // Must resolve (not reject) despite the mocked write throwing.
  const result = await sweepExpiredPos(ORG, new Date('2026-06-20'))

  expect(result.expiredPoIds).toContain(String(po._id))
  expect((await PoDraft.findById(po._id))!.get('status')).toBe('expired')
  expect(closeoutMock).toHaveBeenCalled()
})
