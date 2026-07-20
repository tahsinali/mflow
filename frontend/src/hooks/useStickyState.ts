import { useEffect } from 'react'
import { useState } from 'react'

// Filter selections that survive a page refresh.
//
// sessionStorage, deliberately — NOT localStorage. These filters narrow a live work board, and the
// controls only render when the board spans >=2 values (see TaskQueue/AllTasksPage). A filter that
// outlived the tab would greet the next shift with a stale dispatch date and an empty queue. Per-tab
// and cleared when the tab closes is the behaviour we want: a refresh keeps your place, a fresh start
// starts fresh.
export function useStickyState(key: string, initial = ''): [string, (v: string) => void] {
  const [value, setValue] = useState<string>(() => {
    try { return sessionStorage.getItem(key) ?? initial } catch { return initial }   // private mode / disabled storage
  })
  const set = (next: string) => {
    setValue(next)
    try {
      if (next) sessionStorage.setItem(key, next)
      else sessionStorage.removeItem(key)
    } catch { /* non-fatal: the filter still works for this page view */ }
  }
  return [value, set]
}

// Drop a restored filter value that no longer exists in the freshly-loaded data.
//
// Without this, refreshing after the last job for a client shipped would leave that client selected
// while its <select> is no longer rendered (the >=2 gate) — an empty board with no visible control to
// clear it. Waits for `ready` so it never prunes against the empty first render, before data arrives.
//
// An EMPTY option list is never grounds for pruning: that's equally the signature of a failed fetch,
// and discarding someone's filters because the network blipped is its own annoyance. A genuinely
// empty board has nothing to filter anyway, and a stale value is pruned as soon as real data lands.
export function usePruneStaleFilter(
  value: string, set: (v: string) => void, validValues: string[], ready: boolean,
) {
  const validKey = validValues.join(' ')
  useEffect(() => {
    if (!ready || !value || validValues.length === 0) return
    if (!validValues.includes(value)) set('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, value, validKey])
}
