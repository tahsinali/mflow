import { test, expect } from 'vitest'
import { parseInspectionPhotos, MAX_INSPECTION_PHOTOS_PER_READING, MAX_INSPECTION_PHOTOS } from './services/photos'

// Grain-inspection photos are capped PER READING (per tag), not across the whole inspection: a QM
// documents moisture, foreign matter, size, etc. each with its own set of shots. Guards the fix for
// the bug where a single 5-photo total locked every reading's capture control.

const url = (n: number) => `https://storage.googleapis.com/mflow/inspections/p${n}.jpg`

test('each tag keeps its own quota — 5 moisture + 5 foreignMatter both survive', () => {
  const raw = [
    ...Array.from({ length: 5 }, (_, i) => ({ url: url(i), tag: 'moisture' })),
    ...Array.from({ length: 5 }, (_, i) => ({ url: url(100 + i), tag: 'foreignMatter' })),
  ]
  const out = parseInspectionPhotos(raw)
  expect(out).toHaveLength(10)
  expect(out.filter(p => p.tag === 'moisture')).toHaveLength(MAX_INSPECTION_PHOTOS_PER_READING)
  expect(out.filter(p => p.tag === 'foreignMatter')).toHaveLength(MAX_INSPECTION_PHOTOS_PER_READING)
})

test('a single tag is trimmed to its per-reading cap', () => {
  const raw = Array.from({ length: 9 }, (_, i) => ({ url: url(i), tag: 'moisture' }))
  const out = parseInspectionPhotos(raw)
  expect(out).toHaveLength(MAX_INSPECTION_PHOTOS_PER_READING)
  expect(out.every(p => p.tag === 'moisture')).toBe(true)
})

test('unknown tags collapse to "other" and share the "other" quota', () => {
  const raw = Array.from({ length: 8 }, (_, i) => ({ url: url(i), tag: 'not-a-real-tag' }))
  const out = parseInspectionPhotos(raw)
  expect(out).toHaveLength(MAX_INSPECTION_PHOTOS_PER_READING)
  expect(out.every(p => p.tag === 'other')).toBe(true)
})

test('total across all tags is bounded by the sanity ceiling', () => {
  // 30 tags × 6 each would be 180; the total ceiling clamps the parsed list.
  const tags = ['moisture', 'foreignMatter', 'broken', 'damaged', 'liveInsects', 'deadInsects',
    'weevilled', 'admixture', 'discoloured', 'chalky', 'immature', 'sizeUniformity', 'bulkDensity',
    'gluten', 'odour', 'visual', 'fumigation', 'sensory', 'sample', 'other']
  const raw: { url: string; tag: string }[] = []
  let n = 0
  for (const tag of tags) for (let i = 0; i < 6; i++) raw.push({ url: url(n++), tag })
  const out = parseInspectionPhotos(raw)
  expect(out.length).toBeLessThanOrEqual(MAX_INSPECTION_PHOTOS)
  // and still no single tag exceeds its per-reading cap
  for (const tag of tags) {
    expect(out.filter(p => p.tag === tag).length).toBeLessThanOrEqual(MAX_INSPECTION_PHOTOS_PER_READING)
  }
})

test('non-https urls are dropped and do not consume a tag slot', () => {
  const raw = [
    { url: 'not-a-url', tag: 'moisture' },
    { url: '', tag: 'moisture' },
    ...Array.from({ length: 5 }, (_, i) => ({ url: url(i), tag: 'moisture' })),
  ]
  const out = parseInspectionPhotos(raw)
  expect(out).toHaveLength(5)
})
