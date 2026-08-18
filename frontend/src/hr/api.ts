import { apiGet, apiPatch } from '../api/client'

// Employee-master API — the Employees page (plant-manager gated). Bank details never appear in the
// list response by design (backend/src/models/User.ts `bank.*` is `select: false`); they're only
// readable one employee at a time via GET /:id/profile, for the edit form.

export type WageType = 'daily' | 'hourly' | 'monthly'

// Row shape returned by GET /users — a superset (email, login code, etc.) that this page only reads
// the employee-relevant fields from.
export interface EmployeeRow {
  id: string
  firebaseUid: string
  displayName: string
  roles: string[]
  phone: string
  wageType: WageType | null
  joinedOn: string | null
  leftOn: string | null
  isActive: boolean
}

export interface EmployeeProfile {
  id: string
  phone: string
  address: string
  wageType: WageType | null
  joinedOn: string | null
  leftOn: string | null
  bank: { accountNumber: string; ifsc: string; holderName: string }
}

export const fetchEmployees = () => apiGet<EmployeeRow[]>('/users')
export const fetchEmployeeProfile = (id: string) => apiGet<EmployeeProfile>(`/users/${id}/profile`)

export const updateEmployeeProfile = (id: string, patch: {
  phone?: string | null
  address?: string | null
  wageType?: WageType | null
  bank?: { accountNumber?: string; ifsc?: string; holderName?: string } | null
}) => apiPatch<{ ok: boolean }>(`/users/${id}/profile`, patch)

export const updateEmployment = (id: string, patch: { joinedOn?: string | null; leftOn?: string | null }) =>
  apiPatch<{ ok: boolean; joinedOn: string | null; leftOn: string | null }>(`/users/${id}/employment`, patch)
