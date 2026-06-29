import { describe, expect, it } from 'vitest'
import { aggregatePoLines, allocationsForSku } from './services/poRun'

// A run aggregates the lines of its member POs into ONE production line-set: same client, same
// dispatch date, lines summed by clientSku. This is what stops NOICE's two daily POs (same SKUs,
// two warehouses) from minting double the milling/packing work — the floor produces the combined
// quantity once. Per-PO line detail is preserved separately (sourcePos) for the dispatch split.

describe('aggregatePoLines — sum member-PO lines by clientSku', () => {
  it('sums quantities for a SKU that appears in two member POs', () => {
    const a = [{ clientSku: 'SH-1KG', qty: 100, unitPrice: 50, grainVariety: 'sharbati', packSizeGrams: 1000 }]
    const b = [{ clientSku: 'SH-1KG', qty: 60, unitPrice: 50, grainVariety: 'sharbati', packSizeGrams: 1000 }]
    const out = aggregatePoLines([{ lines: a }, { lines: b }])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ clientSku: 'SH-1KG', qty: 160, unitPrice: 50, grainVariety: 'sharbati', packSizeGrams: 1000 })
  })

  it('keeps SKUs that appear in only one member PO', () => {
    const a = [{ clientSku: 'SH-400G', qty: 40 }, { clientSku: 'SATTU-500G', qty: 20 }]
    const b = [{ clientSku: 'SH-400G', qty: 10 }, { clientSku: 'BESAN-500G', qty: 5 }]
    const out = aggregatePoLines([{ lines: a }, { lines: b }])
    const bySku = Object.fromEntries(out.map(l => [l.clientSku, l.qty]))
    expect(bySku).toEqual({ 'SH-400G': 50, 'SATTU-500G': 20, 'BESAN-500G': 5 })
  })

  it('is identity for a run of one PO (the common single-warehouse case)', () => {
    const a = [{ clientSku: 'RAGI-1KG', qty: 30, unitPrice: 80 }]
    const out = aggregatePoLines([{ lines: a }])
    expect(out).toEqual(a)
  })
})

describe('allocationsForSku — per-PO ordered units for one SKU across a run', () => {
  const sourcePos = [
    { poNumber: 'A', clientGstin: 'G1', lines: [{ clientSku: 'SH-1KG', qty: 100 }, { clientSku: 'SATTU-500G', qty: 20 }] },
    { poNumber: 'B', clientGstin: 'G1', lines: [{ clientSku: 'SH-1KG', qty: 60 }] },
  ]

  it('splits a shared SKU into a per-PO allocation (this is the dispatch-split key)', () => {
    expect(allocationsForSku('SH-1KG', sourcePos)).toEqual([
      { poNumber: 'A', clientGstin: 'G1', units: 100 },
      { poNumber: 'B', clientGstin: 'G1', units: 60 },
    ])
  })

  it('omits POs that do not order the SKU', () => {
    expect(allocationsForSku('SATTU-500G', sourcePos)).toEqual([
      { poNumber: 'A', clientGstin: 'G1', units: 20 },
    ])
  })
})
