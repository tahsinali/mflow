// Shared date-range presets for history views (PO viewer, challan viewer). Presets resolve to a
// local-time (IST for the user) window, returned as ISO strings for the backend's createdAt filter.

export type Preset = 'today' | 'yesterday' | '7d' | '30d' | '90d' | 'custom'

export const DATE_PRESETS: { key: Preset; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Last 30 days' },
  { key: '90d', label: 'Last 90 days' },
  { key: 'custom', label: 'Custom' },
]

const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
const endOfDay = (d: Date) => { const x = new Date(d); x.setHours(23, 59, 59, 999); return x }
const daysAgo = (n: number) => { const x = new Date(); x.setDate(x.getDate() - n); return x }

export function rangeFor(preset: Preset, from: string, to: string): { from?: string; to?: string } {
  switch (preset) {
    case 'today': return { from: startOfDay(new Date()).toISOString(), to: endOfDay(new Date()).toISOString() }
    case 'yesterday': return { from: startOfDay(daysAgo(1)).toISOString(), to: endOfDay(daysAgo(1)).toISOString() }
    case '7d': return { from: startOfDay(daysAgo(6)).toISOString(), to: endOfDay(new Date()).toISOString() }
    case '30d': return { from: startOfDay(daysAgo(29)).toISOString(), to: endOfDay(new Date()).toISOString() }
    case '90d': return { from: startOfDay(daysAgo(89)).toISOString(), to: endOfDay(new Date()).toISOString() }
    case 'custom': return {
      from: from ? startOfDay(new Date(from)).toISOString() : undefined,
      to: to ? endOfDay(new Date(to)).toISOString() : undefined,
    }
  }
}
