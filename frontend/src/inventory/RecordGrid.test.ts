import { expect, test } from 'vitest'
import { parseCsv, parseCell, type GridCol } from './RecordGrid'
import { thresholdProblem } from './columns'

type R = { _id: string; name: string; unit: string; parLevel: number; shelfLifeDays?: number; preferredVendorId?: string }
const row: R = { _id: 'a', name: 'Saffron', unit: 'kg', parLevel: 0.02 }
const col = (c: Partial<GridCol<R>> & { key: string; kind: GridCol<R>['kind'] }): GridCol<R> => ({ label: c.key, ...c })

test('CSV: quotes, commas, doubled quotes, CRLF, BOM, blank lines', () => {
  expect(parseCsv('﻿id,Name,Par\r\n1,"Cumin, whole",3\r\n\r\n2,"He said ""hi""",0.5\n')).toEqual([
    ['id', 'Name', 'Par'], ['1', 'Cumin, whole', '3'], ['2', 'He said "hi"', '0.5']])
})

test('numbers: 0 or more, commas allowed, blank only where optional', () => {
  const par = col({ key: 'parLevel', kind: 'num' })
  expect(parseCell(par, ' 1,250.5 ', row)).toEqual({ ok: true, value: 1250.5 })
  expect(parseCell(par, '-1', row).ok).toBe(false)
  expect(parseCell(par, 'abc', row).ok).toBe(false)
  expect(parseCell(par, '', row).ok).toBe(false)
  expect(parseCell(col({ key: 'shelfLifeDays', kind: 'num', optional: true }), '', row)).toEqual({ ok: true, value: '' })
})

test('selects take the value or the label; an unknown one is refused, the current legacy one kept', () => {
  const unit = col({ key: 'unit', kind: 'select', options: [{ v: 'kg', label: 'kg' }, { v: 'L', label: 'litre' }] })
  expect(parseCell(unit, 'Litre', row)).toEqual({ ok: true, value: 'L' })
  expect(parseCell(unit, 'g', row).ok).toBe(false)
  expect(parseCell(unit, 'g', { ...row, unit: 'g' })).toEqual({ ok: true, value: 'g' })
  const vendor = col({ key: 'preferredVendorId', kind: 'select', options: [{ v: '', label: '' }, { v: 'v1', label: 'Spice Co' }] })
  expect(parseCell(vendor, 'spice co', row)).toEqual({ ok: true, value: 'v1' })
  expect(parseCell(vendor, '', row)).toEqual({ ok: true, value: '' })
})

test('required text and custom checks', () => {
  expect(parseCell(col({ key: 'name', kind: 'text', required: true }), '  ', row).ok).toBe(false)
  const key = col({ key: 'varietyKey', kind: 'text', normalize: s => s.toLowerCase().replace(/\s+/g, '-'), validate: v => (v === 'cumin' ? 'taken' : null) })
  expect(parseCell(key, 'Kala Jeera', row)).toEqual({ ok: true, value: 'kala-jeera' })
  expect(parseCell(key, 'Cumin', row)).toEqual({ ok: false, error: 'taken' })
})

test('threshold sets that cannot work', () => {
  expect(thresholdProblem({ parLevel: 10, amberThreshold: 5, redThreshold: 2 })).toBeNull()
  expect(thresholdProblem({ parLevel: 10, amberThreshold: 2, redThreshold: 5 })?.fields).toEqual(['amberThreshold', 'redThreshold'])
  expect(thresholdProblem({ parLevel: 3, amberThreshold: 5, redThreshold: 2 })?.fields).toEqual(['parLevel', 'amberThreshold'])
  expect(thresholdProblem({ parLevel: 0, amberThreshold: 3, redThreshold: 2 })?.fields).toEqual(['parLevel'])
})

test('CSV formula injection: a typed =, +, -, @ opens as text and reads back unchanged', async () => {
  const { unFormula } = await import('./RecordGrid')
  expect(unFormula("'=HYPERLINK(\"x\")")).toBe('=HYPERLINK("x")')
  expect(unFormula("'-5")).toBe('-5')
  expect(unFormula("O'Brien")).toBe("O'Brien")      // an ordinary apostrophe is left alone
  expect(unFormula("'plain")).toBe("'plain")
})
