import type { ProductionMode } from '../workflows/flour'

// Editable config — deploys with the code. Maps product keywords (lowercased substrings, matched
// against a PO line description) to a production mode, so SKUs auto-classify correctly on first
// sight instead of being confirmed one-by-one in production.
//
// First matching rule wins. No match → null (the determiner then falls back to Claude's guess,
// else in_house). Edit + redeploy to change a product's mode; per-SKU overrides remain available
// live in the SKU Catalog UI (/sku-catalog).
//
// Current policy (2026-06-17): only Makhana is repacked; spices are outsourced; everything else
// (attas, besan, sattu, chilla/pancake mixes) is milled in-house.
export const MODE_RULES: { mode: ProductionMode; keywords: string[] }[] = [
  { mode: 'repack', keywords: ['makhana'] },
  {
    mode: 'outsourced',
    keywords: [
      'haldi', 'turmeric',
      'coriander', 'dhaniya',
      'chili', 'chilli', // covers Guntur/Kashmiri chili
      'garam masala',
      'cumin', 'jeera',
      'sabudana',
    ],
  },
  // in_house is the default (sharbati, ragi, khapli, whole wheat, multigrain, jowar, bajra, besan,
  // sattu, chilla mix, vanilla pancake mix, …) — no rule needed.
]

// Returns the configured mode for a description, or null if no rule matches.
export function modeForDescription(description: string): ProductionMode | null {
  const s = description.toLowerCase()
  for (const rule of MODE_RULES) {
    if (rule.keywords.some((k) => s.includes(k))) return rule.mode
  }
  return null
}
