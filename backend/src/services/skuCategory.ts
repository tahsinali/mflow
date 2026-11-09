// Product category for the SKU Profit "Category" view — a reporting grouping, deliberately coarser than
// the Task Planner families (which split by HOW a product is packed, e.g. flour by hand vs FFS).
//
// The family decides first (so a new spice added to a spice family lands in Spices with no code change);
// flour families are then split by grain into wheat / non-wheat. Products with no family fall back to
// their grain variety. Anything unrecognised shows under its own family name, or 'Other'.

export const OTHER_CATEGORY = 'Other'

const FAMILY_CATEGORY: Record<string, string> = {
  'pancakes': 'Breakfast mixes',
  'chilla mix': 'Breakfast mixes',
  'thekua': 'Snacks',
  'sattu mixes': 'Sattu drink mixes',
  'spice in jars': 'Spices',
  'spice in pouches': 'Spices',
  'oils': 'Oils',
  'ghee': 'Ghee',
}

// Wheat-based flours. Multigrain atta is wheat-based; buckwheat (kuttu) is not a wheat.
const WHEAT_GRAINS = new Set(['sharbati', 'mp-wheat', 'khapli', '2xproteinatta', 'multigrain', 'wheat'])
const NON_WHEAT_FLOUR_GRAINS = new Set(['besan', 'jowar', 'kuttu', 'rajgira', 'singadha', 'sprouted-ragi', 'ragi', 'maize', 'bajra', 'sattu'])
// Products not yet in a planner family.
const GRAIN_CATEGORY: Record<string, string> = { thalipeeth: 'Breakfast mixes', makhana: 'Snacks' }

const isFlourFamily = (family: string) => /flour|atta/i.test(family)

export function skuCategory(family: string | null | undefined, grainVariety: string | null | undefined): string {
  const fam = (family ?? '').trim()
  const grain = (grainVariety ?? '').trim().toLowerCase()
  const byFamily = FAMILY_CATEGORY[fam.toLowerCase()]
  if (byFamily) return byFamily
  if (WHEAT_GRAINS.has(grain)) return 'Wheat flours'
  if (NON_WHEAT_FLOUR_GRAINS.has(grain)) return 'Non-wheat flours'
  if (GRAIN_CATEGORY[grain]) return GRAIN_CATEGORY[grain]
  // A flour whose grain isn't set or isn't listed above: say so rather than guess wheat / non-wheat.
  if (fam && isFlourFamily(fam)) return 'Flours (grain not set)'
  return fam || OTHER_CATEGORY
}
