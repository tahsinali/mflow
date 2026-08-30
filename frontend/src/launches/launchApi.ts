import { apiGet, apiPost, apiPatch, apiDelete } from '../api/client'
import type { Launch, LaunchListResponse, LaunchStatus, ItemStatus, LaunchStage } from './types'

// apiGet/apiPost/… already prefix '/api', so paths here are relative to that.

export const listLaunches = (status?: LaunchStatus) =>
  apiGet<LaunchListResponse>(`/launches${status ? `?status=${status}` : ''}`)

export interface LaunchDraft {
  name: string
  targetChannel?: string
  clientGstin?: string | null
  ownerUid?: string
  ownerName?: string
  targetLaunchDate?: string | null
  clientSku?: string | null
  grainVariety?: string | null
  status?: Exclude<LaunchStatus, 'live'>      // 'live' only via goLive() — it verifies config first
  statusNote?: string
}

export const createLaunch = (body: LaunchDraft) => apiPost<Launch>('/launches', body)
export const updateLaunch = (id: string, patch: Partial<LaunchDraft>) => apiPatch<Launch>(`/launches/${id}`, patch)

export interface ItemPatch {
  status?: ItemStatus
  ownerUid?: string
  ownerName?: string
  dueDate?: string | null
  notes?: string
  blockedReason?: string
  title?: string
}
export const patchItem = (id: string, key: string, patch: ItemPatch) =>
  apiPatch<Launch>(`/launches/${id}/items/${encodeURIComponent(key)}`, patch)

export const addItem = (id: string, body: { stage: LaunchStage; title: string; dueDate?: string | null; ownerUid?: string; ownerName?: string; notes?: string; link?: string }) =>
  apiPost<{ key: string; launch: Launch }>(`/launches/${id}/items`, body)

export const removeItem = (id: string, key: string) =>
  apiDelete<Launch>(`/launches/${id}/items/${encodeURIComponent(key)}`)

/** Verified transition to live. Throws on 409; the caller parses the body for `missing`. */
export const goLive = (id: string, body: { force?: boolean; reason?: string } = {}) =>
  apiPost<Launch>(`/launches/${id}/go-live`, body)

// The owner picker's list of real MFlow users (an item may instead carry an external owner by name).
export interface DirectoryUser { uid: string; name: string; roles: string[] }
export const getDirectory = () => apiGet<DirectoryUser[]>('/users/directory')
