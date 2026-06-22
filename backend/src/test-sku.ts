import { test } from 'vitest'
import assert from 'assert'
import { parsePackSize } from './services/skuDetermination'
import { modeForDescription } from './config/productionModes'

test('sku parsePackSize + mode-config assertions', () => {
  const grams = (d: string) => parsePackSize(d).grams

  // FirstClub-style (clean-ish)
  assert.equal(grams('Mill Story Premium Sharbati Freshly Milled Flour 1 kg'), 1000)
  assert.equal(grams('Mill Story Sharbati ( Fine ) Stone Ground Pillow Pouch 1kg'), 1000)
  assert.equal(grams('Mill Story Stone Grounded MP Sharbati Flour (Fine texture) 5kg'), 5000)
  assert.equal(grams('Mill Story Handpicked Makhana 100g'), 100)
  assert.equal(grams('Mill Story Stone Grounded Rajgira Atta (Amaranth) 500g'), 500)
  assert.equal(grams('Mill Story Stone-Ground Whole Wheat atta 5 kg'), 5000)

  // NOICE-style (mangled: broken "k g", decimals)
  assert.equal(grams('NOICE Freshly G round Sharbati Atta (Whole Whe at Flour) 5.0 k g'), 5000)
  assert.equal(grams('NOICE Freshly G round Sharbati Atta (Whole Whe at Flour) 1.0 k g'), 1000)
  assert.equal(grams('NOICE Freshly G round Sharbati Atta (Whole Whe at Flour) 400.0 g'), 400)

  // form + no-size
  assert.equal(parsePackSize('Mill Story Pickle in a glass jar 250 g').form, 'jar')
  assert.equal(parsePackSize('Mill Story Stone Grounded Sattu').grams, null)

  // Production-mode config (against the real PO descriptions).
  // makhana = bought finished & resold → outsourced (lean); spices = received in bulk & repacked
  // in-house → repack (full packing line). See config/productionModes.ts.
  assert.equal(modeForDescription('Mill Story Handpicked Makhana 100g'), 'outsourced')
  assert.equal(modeForDescription('Mill Story Stone Grounded Haldi 100g'), 'repack')
  assert.equal(modeForDescription('Mill Story Stone Grounded Guntur Chili 100g'), 'repack')
  assert.equal(modeForDescription('Mill Story Stone Grounded Coriander (Dhaniya) powder 100g'), 'repack')
  assert.equal(modeForDescription('Mill Story Stone Grounded Garam Masala 100g'), 'repack')
  assert.equal(modeForDescription('Mill Story Sabudana 500g'), 'repack')
  // in-house items (incl. mixes/sattu) fall through to null → in_house
  assert.equal(modeForDescription('NOICE Freshly G round Sharbati Atta (Whole Whe at Flour) 1.0 k g'), null)
  assert.equal(modeForDescription('Mill Story Stone Grounded Chilla Mix'), null)
  assert.equal(modeForDescription('Mill Story Vanilla Multigrain Pancake Mix'), null)
  assert.equal(modeForDescription('Mill Story Stoneground Pure Besan 500 g'), null)
  assert.equal(modeForDescription('Mill Story Stone Grounded Sattu'), null)
})
