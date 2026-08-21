import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'

export interface UpkeepNotification {
  _id: string
  kind: 'sent_back' | 'missed'
  source: 'compliance' | 'incident'
  message: string
  url: string
  status: 'unseen' | 'acknowledged' | 'dismissed'
  createdAt: string
}

// One shared poll backs the bell menu, the banner, and the badge count — same "ambient indicator,
// slow interval, refresh on focus" contract as useComplianceBadge.
export function useNotifications() {
  const { user } = useAuth()
  const [items, setItems] = useState<UpkeepNotification[]>([])

  const load = useCallback(async () => {
    if (!user) return
    try {
      const r = await apiGet<{ notifications: UpkeepNotification[] }>('/notifications')
      setItems(r.notifications)
    } catch { /* an ambient list must never surface an error to the user */ }
  }, [user])

  useEffect(() => {
    load()
    const timer = setInterval(load, 120_000)
    window.addEventListener('focus', load)
    return () => { clearInterval(timer); window.removeEventListener('focus', load) }
  }, [load])

  const acknowledge = async (id: string) => {
    setItems(prev => prev.map(n => (n._id === id ? { ...n, status: 'acknowledged' } : n)))
    try { await apiPost(`/notifications/${id}/acknowledge`) } catch { await load() }
  }
  const dismiss = async (id: string) => {
    setItems(prev => prev.filter(n => n._id !== id))
    try { await apiPost(`/notifications/${id}/dismiss`) } catch { await load() }
  }

  const unseen = items.filter(n => n.status === 'unseen')
  return { items, unseen, acknowledge, dismiss, reload: load }
}
