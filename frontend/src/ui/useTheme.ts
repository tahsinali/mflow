import { useCallback, useEffect, useState } from 'react'

export type Theme = 'light' | 'dark'
const KEY = 'mflow-theme'

function systemTheme(): Theme {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

// No explicit choice → no data-theme attribute → CSS falls through to prefers-color-scheme.
// An explicit choice stamps data-theme and persists, overriding the OS setting either direction.
function applyTheme(explicit: Theme | null) {
  if (explicit) document.documentElement.setAttribute('data-theme', explicit)
  else document.documentElement.removeAttribute('data-theme')
}

export function useTheme(): { theme: Theme; toggle: () => void } {
  const [explicit, setExplicit] = useState<Theme | null>(() => {
    const stored = localStorage.getItem(KEY)
    return stored === 'light' || stored === 'dark' ? stored : null
  })
  useEffect(() => { applyTheme(explicit) }, [explicit])

  const toggle = useCallback(() => {
    setExplicit((current) => {
      const effective = current ?? systemTheme()
      const next: Theme = effective === 'dark' ? 'light' : 'dark'
      localStorage.setItem(KEY, next)
      return next
    })
  }, [])

  return { theme: explicit ?? systemTheme(), toggle }
}
