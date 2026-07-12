import { useState, useCallback } from 'react'

type Theme = 'light' | 'dark'
const KEY = 'dr-theme'

export function useTheme(): { theme: Theme; toggle: () => void } {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem(KEY) as Theme) || 'light')
  const toggle = useCallback(() => {
    setTheme((t) => {
      const next: Theme = t === 'light' ? 'dark' : 'light'
      localStorage.setItem(KEY, next)
      return next
    })
  }, [])
  return { theme, toggle }
}
