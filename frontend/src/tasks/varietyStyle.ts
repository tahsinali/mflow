export interface VarietyStyle { bar: string; idBg: string; idText: string }

const MAP: Record<string, VarietyStyle> = {
  sharbati:          { bar: '#d97706', idBg: '#fef3c7', idText: '#b45309' },
  ragi:              { bar: '#92400e', idBg: '#f5e6d3', idText: '#7c3d12' },
  multigrain:        { bar: '#047857', idBg: '#d1fae5', idText: '#047857' },
  bajra:             { bar: '#6d28d9', idBg: '#ede9fe', idText: '#6d28d9' },
  besan:             { bar: '#ca8a04', idBg: '#fef9c3', idText: '#a16207' },
  maida:             { bar: '#0891b2', idBg: '#cffafe', idText: '#0e7490' },
  'mp-wheat':        { bar: '#b45309', idBg: '#ffedd5', idText: '#9a3412' },
  jowar:             { bar: '#be123c', idBg: '#ffe4e6', idText: '#be123c' },
  khapli:            { bar: '#4d7c0f', idBg: '#ecfccb', idText: '#3f6212' },
  sooji:             { bar: '#0d9488', idBg: '#ccfbf1', idText: '#0f766e' },
  wheat:             { bar: '#a16207', idBg: '#fef3c7', idText: '#854d0e' },
  'foxtail-millet':  { bar: '#7c3aed', idBg: '#f3e8ff', idText: '#6b21a8' },
  'barnyard-millet': { bar: '#0369a1', idBg: '#e0f2fe', idText: '#075985' },
}

function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

// Stable palette for a variety. Known varieties get a hand-picked color; unknown ones get a
// deterministic hue (same variety -> same color every render); null/empty gets neutral gray.
export function varietyStyle(variety?: string | null): VarietyStyle {
  if (!variety) return { bar: '#94a3b8', idBg: '#e2e8f0', idText: '#475569' }
  const v = variety.toLowerCase()
  if (MAP[v]) return MAP[v]
  const hue = hash(v) % 360
  return { bar: `hsl(${hue} 60% 40%)`, idBg: `hsl(${hue} 70% 92%)`, idText: `hsl(${hue} 65% 30%)` }
}
