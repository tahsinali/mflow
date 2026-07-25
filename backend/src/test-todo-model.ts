import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import Todo from './models/Todo'
import { TODO_ROLES, isTodoRole } from './lib/todoRoles'

beforeAll(async () => { await connectDB() })

describe('Todo model + TODO_ROLES', () => {
  it('lists exactly the seven oversight roles', () => {
    expect([...TODO_ROLES].sort()).toEqual(
      ['accountant', 'analyst', 'inventory_manager', 'ops_manager', 'plant_manager', 'quality_manager', 'supervisor'].sort())
    expect(isTodoRole(['miller'])).toBe(false)
    expect(isTodoRole(['miller', 'supervisor'])).toBe(true)
  })

  it('applies schema defaults (status, priority) and has no isTest field', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'personal', title: 'x', createdBy: 'u1' })
    expect(t.status).toBe('not_started')
    expect(t.priority).toBe('medium')
    expect((t as any).isTest).toBeUndefined()
  })
})
