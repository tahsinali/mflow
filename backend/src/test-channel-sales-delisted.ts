import { describe, expect, it } from 'vitest'
import { computePotentiallyDelisted } from './services/channelSalesDelisted'
import { salesReceiptContent } from './services/inboundSales'

const d = (s: string) => new Date(`${s}T00:00:00Z`)
const row = (saleDate: string, productName: string, city: string, units = 1) => ({ saleDate: d(saleDate), productName, city, units })
const asOf = d('2026-12-27')
const rows = [
  row('2026-12-27', 'Besan', 'BLR', 5), row('2026-12-27', 'Besan', 'HYD', 2),
  row('2026-12-19', 'Jeera', 'HYD', 8), row('2026-12-10', 'Jeera', 'HYD', 4), row('2026-12-27', 'Jeera', 'BLR', 9),
  row('2026-12-25', 'Khapli', 'HYD', 30),
  row('2026-12-20', 'Sattu', 'HYD', 6), row('2026-12-26', 'Sattu', 'HYD', 3),   // sold the day before: one zero day is not enough
  row('2026-12-26', 'Besan', 'BLR', 5),
  row('2026-11-25', 'Old', 'HYD', 50),      // 31 days before: outside the lookback
  row('2026-12-28', 'Besan', 'HYD', 1),     // after the report day: ignored
]

describe('potentially delisted', () => {
  it('lists a product with zero sales in one city even though the other city sold it', () => {
    const r = computePotentiallyDelisted(rows, asOf)
    expect(r.from).toEqual(d('2026-12-26'))
    expect(r.cities).toEqual([
      { city: 'BLR', reported: true, items: [] },
      { city: 'HYD', reported: true, items: [
        { productName: 'Khapli', lastSold: d('2026-12-25'), priorUnits: 30 },
        { productName: 'Jeera', lastSold: d('2026-12-19'), priorUnits: 12 },
      ] },
    ])
  })

  it('does not call a whole city delisted when the report has no rows for it', () => {
    const r = computePotentiallyDelisted(rows.filter(x => !(x.city === 'HYD' && +x.saleDate >= +asOf)), asOf)
    expect(r.cities[1]).toEqual({ city: 'HYD', reported: false, items: [] })
    const dayBefore = computePotentiallyDelisted(rows.filter(x => !(x.city === 'HYD' && +x.saleDate === +d('2026-12-26'))), asOf)
    expect(dayBefore.cities[1].reported).toBe(false)
  })

  it('treats a name that only changed capitals as the same product', () => {
    const r = computePotentiallyDelisted([row('2026-11-30', 'Moringa drink mix', 'BLR'), row('2026-12-26', 'Besan', 'BLR'), row('2026-12-27', 'Moringa Drink Mix', 'BLR')], asOf)
    expect(r.cities[0].items).toEqual([])
  })

  it('never relays a link from the file, and caps names and rows; ordinary names are untouched', () => {
    const item = (productName: string) => ({ productName, lastSold: asOf, priorUnits: 1 })
    const items = [
      item('Pay at https://phish.example/x now'), item('Go phish.example/x'), item('Mail a@phish.example'),
      item('пример.рф/x'), item('1.2.3.4/x'), item('_https://phish.example'), item('phish\uFF0Eexample'), item('phish\u3002example'), item('x'.repeat(200000)),
      item('Atta (Maize) 2.5kg - Coriander(Dhaniya)'), item('Z'.repeat(500)),
      ...Array.from({ length: 45 }, (_, i) => item(`P${i}`)),
    ]
    const c = salesReceiptContent({ status: 'committed', reason: 'ingested' }, { from: 'a@firstclub.co.in', subject: 'MTD' },
      { from: asOf, asOf, cities: [{ city: 'HYD', reported: true, items }] })
    for (const out of [c.html, c.text]) {
      expect(out).not.toMatch(/phish[^ ]*example|пример[^ ]*рф|1\.2\.3|https?:|@phish/)
      expect(out).toContain('Atta (Maize) 2.5kg - Coriander(Dhaniya)')
      expect(out).not.toContain('Z'.repeat(101))
      expect(out).toContain('and 16 more')
    }
  })

  it('goes in the loaded receipt, and never in a NOT-loaded one', () => {
    const evt = { from: 'a@firstclub.co.in', subject: 'MTD' }
    const r = computePotentiallyDelisted([...rows, row('2026-12-20', '<b>X</b>', 'HYD')], asOf)
    const c = salesReceiptContent({ status: 'committed', reason: 'ingested', channel: 'firstclub', window: { from: d('2026-12-01'), to: asOf } }, evt, r)
    expect(c.text).toContain('Potentially delisted: no sales on 26 Dec or 27 Dec')
    expect(c.text).toContain('Hyderabad (3)')
    expect(c.text).toContain('- Jeera: last sold 19 Dec, 12 units')
    expect(c.html).toContain('b X /b')
    expect(c.html).not.toContain('<b>')
    expect(salesReceiptContent({ status: 'rejected', reason: 'no_csv_attachment' }, evt, r).text).not.toContain('delisted')
  })
})
