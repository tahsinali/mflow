import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  parseChannelSalesCsv, parseDdMmYyyy, splitCsvLine, ChannelSalesParseError,
} from './services/channelSalesParse'

const fixture = (n: string) => readFileSync(join(__dirname, 'test/fixtures', n), 'utf8')
const HEADER = 'sale_date,FCN,product_name,Brand,City,Sum of units_sold,Sum of gmv'

describe('channel sales CSV parser', () => {
  it('splits quoted fields containing commas without corrupting the row', () => {
    expect(splitCsvLine('01-08-2026,"FC1","Flour, Fine (7 Grains), 1kg","MS","BLR","25","3725"'))
      .toEqual(['01-08-2026', 'FC1', 'Flour, Fine (7 Grains), 1kg', 'MS', 'BLR', '25', '3725'])
  })

  it('reads DD-MM-YYYY as a UTC calendar day and rejects impossible dates', () => {
    const d = parseDdMmYyyy('09-08-2026')!
    expect([d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]).toEqual([2026, 7, 9])
    // 32-01 and 31-02 must NOT silently roll over into the next month.
    expect(parseDdMmYyyy('32-01-2026')).toBeNull()
    expect(parseDdMmYyyy('31-02-2026')).toBeNull()
    expect(parseDdMmYyyy('2026-08-09')).toBeNull()
  })

  it('parses the real FirstClub export end to end', () => {
    const p = parseChannelSalesCsv(fixture('firstclub-mtd-full.csv'))
    expect(p.rejected).toEqual([])
    expect(p.rows).toHaveLength(1087)
    expect(p.rows.reduce((s, r) => s + r.units, 0)).toBe(15678)
    expect(p.rows.reduce((s, r) => s + r.gmv, 0)).toBe(3262882)
    expect(p.window!.from.toISOString().slice(0, 10)).toBe('2026-08-01')
    expect(p.window!.to.toISOString().slice(0, 10)).toBe('2026-08-31')
    expect(new Set(p.rows.map(r => r.city))).toEqual(new Set(['BLR', 'HYD']))
  })

  it('reports the partial export\'s own narrower window', () => {
    const p = parseChannelSalesCsv(fixture('firstclub-mtd-partial.csv'))
    expect(p.rows).toHaveLength(819)
    expect(p.window!.to.toISOString().slice(0, 10)).toBe('2026-08-23')
  })

  it('the overlapping report is a strict subset with identical values — the property dedup relies on', () => {
    const key = (r: any) => `${r.saleDate.toISOString()}|${r.channelSku}|${r.city}`
    const full = new Map(parseChannelSalesCsv(fixture('firstclub-mtd-full.csv')).rows.map(r => [key(r), r]))
    const part = parseChannelSalesCsv(fixture('firstclub-mtd-partial.csv')).rows
    for (const r of part) {
      const f = full.get(key(r))
      expect(f, `row ${key(r)} missing from the fuller report`).toBeTruthy()
      expect([f!.units, f!.gmv]).toEqual([r.units, r.gmv])
    }
  })

  it('upper-cases city so casing never splits a group', () => {
    const p = parseChannelSalesCsv(`${HEADER}\n01-08-2026,"FC1","P","MS","blr","5","100"`)
    expect(p.rows[0].city).toBe('BLR')
  })

  it('tolerates a BOM, CRLF line endings and blank trailing lines', () => {
    const p = parseChannelSalesCsv(`﻿${HEADER}\r\n01-08-2026,"FC1","P","MS","BLR","5","100"\r\n\r\n`)
    expect(p.rows).toHaveLength(1)
  })

  it('throws when an identifying column is absent rather than importing a half-read file', () => {
    expect(() => parseChannelSalesCsv('sale_date,FCN\n01-08-2026,"FC1"'))
      .toThrow(ChannelSalesParseError)
    expect(() => parseChannelSalesCsv('')).toThrow(/empty_file/)
  })

  it('accepts a file with NO City column and attributes it to the single market', () => {
    // FirstClub's earliest reports predate Hyderabad opening and carry no City column at all.
    const p = parseChannelSalesCsv([
      'sale_date,FCN,product_name,Brand,Sum of units_sold,Sum of gmv',
      '01-06-2026,"FC1","Ragi 1kg","MS","10","1000"',
      '02-06-2026,"FC1","Ragi 1kg","MS","4","400"',
    ].join('\n'))
    expect(p.rejected).toEqual([])
    expect(p.rows).toHaveLength(2)
    expect(p.rows.every(r => r.city === 'BLR')).toBe(true)
    expect(p.cityAssumed).toBe(true)
  })

  it('honours an explicit default city, and does not claim the assumption when City is present', () => {
    const noCity = parseChannelSalesCsv(
      'sale_date,FCN,product_name,Sum of units_sold,Sum of gmv\n01-06-2026,"FC1","P","10","100"',
      { defaultCity: 'hyd' })
    expect(noCity.rows[0].city).toBe('HYD')

    const withCity = parseChannelSalesCsv(`${HEADER}\n01-08-2026,"FC1","P","MS","HYD","5","100"`)
    expect(withCity.cityAssumed).toBe(false)
    expect(withCity.rows[0].city).toBe('HYD')
  })

  it('reads the renamed "Sum of total_gmv" column as GMV (FirstClub, from 28 Sep 2026)', () => {
    const p = parseChannelSalesCsv(
      'sale_date,FCN,product_name,brand,city,Sum of units_sold,Sum of total_gmv\n01-10-2026,"FC1","P","MS","BLR","29","4321"')
    expect(p.rows).toHaveLength(1)
    expect(p.rows[0].units).toBe(29)
    expect(p.rows[0].gmv).toBe(4321)
  })

  it('reads the renamed product_id column as the listing id (FirstClub, from 11 Nov 2026)', () => {
    const p = parseChannelSalesCsv(
      'date,product_id,product_name,brand,city,Sum of units_sold,Sum of total_gmv\n01-11-2026,"FC260225017489","P","MS","BLR","5","1205"')
    expect(p.rejected).toEqual([])
    expect(p.rows).toHaveLength(1)
    expect(p.rows[0].channelSku).toBe('FC260225017489')
    expect(p.rows[0].saleDate.toISOString().slice(0, 10)).toBe('2026-11-01')
    expect(p.rows[0].gmv).toBe(1205)
  })

  it('fills a BLANK city cell in a file that does have the column', () => {
    const p = parseChannelSalesCsv(`${HEADER}\n01-08-2026,"FC1","P","MS","","5","100"`)
    expect(p.rows[0].city).toBe('BLR')
    expect(p.cityAssumed).toBe(false)   // the column existed; only the cell was empty
  })

  it('skips unusable rows individually and reports each with its line number', () => {
    const p = parseChannelSalesCsv([
      HEADER,
      '01-08-2026,"FC1","Good","MS","BLR","5","100"',
      'not-a-date,"FC2","Bad date","MS","BLR","5","100"',
      '02-08-2026,"","No identity","MS","BLR","5","100"',
      '03-08-2026,"FC3","Bad number","MS","BLR","abc","100"',
    ].join('\n'))
    expect(p.rows).toHaveLength(1)
    expect(p.rejected.map(r => r.line)).toEqual([3, 4, 5])
    expect(p.rejected[0].reason).toMatch(/bad_date/)
  })

  describe('renamed columns read by content', () => {
    const NOV = () => fixture('firstclub-mtd-nov-product-id.csv')

    it('a known alias is not reported as a guess', () => {
      expect(parseChannelSalesCsv(NOV()).inferred).toEqual([])
    })

    it('loads the real Nov file when the listing-id column has a name we have never seen', () => {
      const text = NOV().replace(/^date,product_id,/, 'date,listing_ref,')
      const p = parseChannelSalesCsv(text)
      expect(p.inferred).toEqual([{ field: 'channelSku', header: 'listing_ref' }])
      expect(p.rejected).toEqual([])
      expect(p.rows).toHaveLength(446)
      expect(p.rows.reduce((s, r) => s + r.units, 0)).toBe(6065)
      expect(p.rows.reduce((s, r) => s + r.gmv, 0)).toBe(1238811)
    })

    it('identifies every column when ALL the names are new, and gets units vs GMV the right way round', () => {
      const lines = NOV().split(/\r?\n/)
      lines[0] = 'day,ref,item,maker,market,qty,revenue'
      const p = parseChannelSalesCsv(lines.join('\n'))
      expect(p.inferred.map(c => c.field).sort()).toEqual(['channelSku', 'city', 'gmv', 'productName', 'saleDate', 'units'])
      expect(p.rows).toHaveLength(446)
      expect(p.rows.reduce((s, r) => s + r.units, 0)).toBe(6065)
      expect(p.rows.reduce((s, r) => s + r.gmv, 0)).toBe(1238811)
      expect(p.cityAssumed).toBe(false)
    })

    it('reads a renamed City column rather than quietly filing HYD sales under BLR', () => {
      const p = parseChannelSalesCsv('date,FCN,product_name,brand,market,units,gmv\n01-11-2026,"FC1","Atta Whole Wheat 1kg","MS","HYD","2","300"')
      expect(p.inferred).toEqual([{ field: 'city', header: 'market' }])
      expect(p.rows[0].city).toBe('HYD')
    })

    it('rejects when two unknown number columns cannot be told apart', () => {
      expect(() => parseChannelSalesCsv('date,FCN,product_name,a,b\n01-11-2026,"FC1","Atta 1kg x","5","5"\n02-11-2026,"FC1","Atta 1kg x","9","9"'))
        .toThrow(/missing_columns:units,gmv/)
    })

    it('will not take a column as GMV when it is smaller than the units', () => {
      expect(() => parseChannelSalesCsv('date,FCN,product_name,units,mystery\n01-11-2026,"FC1","Atta 1kg x","50","3"'))
        .toThrow(/missing_columns:gmv/)
    })

    it('rejects when two unknown columns both look like listing ids', () => {
      expect(() => parseChannelSalesCsv('date,ref_a,ref_b,product_name,units,gmv\n01-11-2026,"FC1234567","FC7654321","Atta 1kg x","5","500"'))
        .toThrow(/missing_columns:channelSku/)
    })
  })
})
