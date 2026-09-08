// Product categories for the channel report. Keyword rules on the LISTING NAME, because that name is
// all the channel gives us — there is no product master behind a FirstClub row, and joining one in
// would be guesswork the moment they relist something under a new name.
//
// The rules are ordered and deliberately plain rather than clever. Order carries real decisions:
// "Chilla Mix" must not fall into chilli, and "Sprouted Ragi" is a millet before it is anything
// else. A rule you can read is a rule you can correct — anything unmatched lands in 'Other' rather
// than being forced into a bucket, so a new listing shows up as unclassified instead of quietly
// inflating a category.

export const CATEGORY_RULES: { name: string; test: (n: string) => boolean }[] = [
  // Spices first: the words are unambiguous, and this keeps "chilli" out of everything else.
  { name: 'Spices & powders', test: n => /haldi|turmeric|chili|chilli|coriander|dhaniya|cumin|jeera|garam masala/.test(n) },
  // Mixes before flours: a pancake mix is mostly flour by weight but is not sold as one. Thalipeeth
  // is deliberately NOT here — it reports as a flour (both spellings; the listing says "Thallipeet").
  { name: 'Pancake & batter mixes', test: n => /pancake|chilla/.test(n) },
  // Vrat & seasonal before the flours: rajgira, kuttu and singadha ARE flours, but they sell on
  // fasting-season demand alongside makhana and sabudana, not on everyday flour demand.
  { name: 'Vrat & seasonal', test: n => /rajgira|amaranth|kuttu|buckwheat|singadha|water chestnut|makhana|sabudana/.test(n) },
  { name: 'Sattu & besan', test: n => /sattu|besan/.test(n) },
  { name: 'Wheat flour', test: n => /sharbati|whole wheat|mp wheat|khapli|emmer/.test(n) },
  { name: 'Millets & other flours', test: n => /ragi|jowar|sorghum|bajra|multigrain|maize|makki|protein flour|thalipeeth|thallipeet|thalipeet/.test(n) },
]

/** Fixed display order — a table whose rows reshuffle between windows is hard to read. */
export const CATEGORY_ORDER = [
  'Wheat flour', 'Spices & powders', 'Millets & other flours',
  'Vrat & seasonal', 'Sattu & besan', 'Pancake & batter mixes', 'Other',
]

export const categoryOf = (productName: string): string => {
  const n = productName.toLowerCase()
  return CATEGORY_RULES.find(r => r.test(n))?.name ?? 'Other'
}
