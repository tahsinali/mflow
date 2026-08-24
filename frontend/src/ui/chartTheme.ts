import { useMemo } from 'react'
import { useTheme } from './useTheme'

// Chart colours, per theme. NOT a flip of one palette: each set was stepped for its own surface and
// checked with the dataviz validator (lightness band, chroma floor, CVD separation, normal-vision
// floor, contrast) against that mode's chart ground — light #f4f5f9, dark #16161d. Both pass.
//
// Six slots on purpose. Eight could not clear the adjacent-pair separation checks at these
// lightnesses, and these charts are SKU mixes with few slices; a 7th series folds into "Other"
// rather than inventing a hue (see SERIES_CAP / foldToOther below).
//
// The worst adjacent pair sits in the 6–8 ΔE CVD band, which is only legal WITH secondary encoding —
// so the pie keeps its direct slice labels. Don't remove them.
const SERIES_LIGHT = ['#6d3fd4', '#a16207', '#0e7f57', '#c2410c', '#2a6ebd', '#c0334c']
const SERIES_DARK  = ['#9b7cf0', '#b0851f', '#26a05e', '#d1682c', '#4a90e2', '#e8556f']

export const SERIES_CAP = SERIES_LIGHT.length

export interface ChartTheme {
  series: string[]
  axis: string        // tick labels
  grid: string        // gridlines / label leader lines
  ink: string         // in-chart text that isn't a tick
  good: string
  bad: string
  warn: string
  accent: string
  surface: string
}

// Reads the live token values off :root so charts follow the same custom properties every other
// component does — including the in-app theme toggle, which only swaps those properties. Recomputed
// when the theme changes (that's what `theme` is doing in the dep list).
export function useChartTheme(): ChartTheme {
  const { theme } = useTheme()
  return useMemo(() => {
    const s = getComputedStyle(document.documentElement)
    const v = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback
    return {
      series: theme === 'dark' ? SERIES_DARK : SERIES_LIGHT,
      axis: v('--color-ink-faint', '#9a9aa8'),
      grid: v('--color-line-soft', 'rgba(40,40,60,0.07)'),
      ink: v('--color-ink-soft', '#6a6b78'),
      good: v('--color-good', '#1faa63'),
      bad: v('--color-bad', '#e13f56'),
      warn: v('--color-warn', '#d97a16'),
      accent: v('--color-accent', '#7c4fe0'),
      surface: v('--color-surface-solid', '#ffffff'),
    }
  }, [theme])
}

// Cap a categorical series list at the palette size, summing the tail into a single "Other" slice —
// the alternative (cycling hues) makes two different entities share a colour, which silently lies.
export function foldToOther<T>(
  rows: T[], value: (r: T) => number, label: (r: T) => string,
): { name: string; value: number }[] {
  const sorted = [...rows].sort((a, b) => value(b) - value(a))
  if (sorted.length <= SERIES_CAP) return sorted.map(r => ({ name: label(r), value: value(r) }))
  const head = sorted.slice(0, SERIES_CAP - 1).map(r => ({ name: label(r), value: value(r) }))
  const rest = sorted.slice(SERIES_CAP - 1).reduce((s, r) => s + value(r), 0)
  return [...head, { name: 'Other', value: rest }]
}
