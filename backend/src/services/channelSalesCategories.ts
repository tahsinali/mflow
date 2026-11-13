// Product categories for the channel report. Keyword rules on the LISTING NAME, because that name is
// all the channel gives us — there is no product master behind a FirstClub row, and joining one in
// would be guesswork the moment they relist something under a new name.
//
// The rules are ordered and deliberately plain rather than clever. Order carries real decisions:
// "Chilla Mix" must not fall into chilli, and "Sprouted Ragi" is a millet before it is anything
// else. A rule you can read is a rule you can correct — anything unmatched lands in 'Other' rather
// than being forced into a bucket, so a new listing shows up as unclassified instead of quietly
// inflating a category.

// The six categories match the Profit Contribution page's Category view (services/skuCategory.ts),
// so a "Wheat flours" number means the same thing on both pages (Tahsin, 2026-11-13).
export const CATEGORY_RULES: { name: string; test: (n: string) => boolean }[] = [
  // Drink premixes before everything: "Coffee Hazelnut Sattu Drink Mix" must not land in flours (sattu)
  // and "Masala Flavoured Sattu Premix" must not land in spices (masala).
  { name: 'Drink premixes (small)', test: n => /drink mix|premix/.test(n) },
  // Spices next: the words are unambiguous, and this keeps "chilli" out of everything else. Masala
  // blends (chole, sambar, kitchen king…) are spices too; "chilly" is how one listing spells it.
  { name: 'Spices', test: n => /haldi|turmeric|chili|chilly|chilli|coriander|dhaniya|cumin|jeera|masala/.test(n) },
  // Mixes before flours: a pancake mix is mostly flour by weight but is not sold as one. Thalipeeth
  // is deliberately NOT here — it reports as a flour (both spellings; the listing says "Thallipeet").
  { name: 'Breakfast (pancakes and chilla)', test: n => /pancake|chilla/.test(n) },
  { name: 'Snacks (small)', test: n => /thekua|makhana/.test(n) },
  // Wheat before non-wheat. Multigrain atta (62% wheat) and the 2x Protein flour are wheat-based —
  // the same call the Profit Contribution page makes.
  { name: 'Wheat flours', test: n => /sharbati|whole wheat|mp wheat|khapli|emmer|multigrain|protein flour/.test(n) },
  // Every other flour, including the fasting-season ones (rajgira, kuttu, singadha), sattu and besan.
  { name: 'Non-wheat flours', test: n => /ragi|jowar|sorghum|bajra|maize|makki|thalipeeth|thallipeet|thalipeet|rajgira|amaranth|kuttu|buckwheat|singadha|water chestnut|sattu|besan/.test(n) },
]

/** Fixed display order — a table whose rows reshuffle between windows is hard to read. */
export const CATEGORY_ORDER = [
  'Spices', 'Breakfast (pancakes and chilla)', 'Wheat flours', 'Non-wheat flours',
  'Drink premixes (small)', 'Snacks (small)', 'Other',
]

export const categoryOf = (productName: string): string => {
  const n = productName.toLowerCase()
  return CATEGORY_RULES.find(r => r.test(n))?.name ?? 'Other'
}
