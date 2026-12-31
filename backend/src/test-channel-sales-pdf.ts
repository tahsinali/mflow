import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { PassThrough } from 'stream'
import type { Response } from 'express'
import { parseChannelSalesCsv } from './services/channelSalesParse'
import { computeChannelSalesAnalytics, type SaleRowLite } from './services/channelSalesAnalytics'
import { channelSalesPdfFilename, streamChannelSalesPdf } from './services/channelSalesPdf'

const real = () => parseChannelSalesCsv(
  readFileSync(join(__dirname, 'test/fixtures/firstclub-mtd-full.csv'), 'utf8')).rows as SaleRowLite[]

// Render to a buffer through a fake Response, the way the route streams it to the browser.
function render(a: ReturnType<typeof computeChannelSalesAnalytics>, city = 'ALL'): Promise<{
  buf: Buffer; headers: Record<string, string>
}> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const sink = new PassThrough()
    const headers: Record<string, string> = {}
    ;(sink as any).setHeader = (k: string, v: string) => { headers[k] = v }
    sink.on('data', c => chunks.push(Buffer.from(c)))
    sink.on('end', () => resolve({ buf: Buffer.concat(chunks), headers }))
    sink.on('error', reject)
    streamChannelSalesPdf(sink as unknown as Response, a, { city, insight: null })
  })
}

describe('channel sales PDF', () => {
  it('renders the real export as a PDF, with a named attachment', async () => {
    const rows = real()
    const { buf, headers } = await render(computeChannelSalesAnalytics(rows, rows))
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(buf.length).toBeGreaterThan(5000)
    expect(headers['Content-Type']).toBe('application/pdf')
    expect(headers['Content-Disposition']).toContain('channel-sales-2026-08-01_2026-08-31.pdf')
  })

  // The empty case returns early, before any table — a path a populated fixture never exercises.
  it('still produces a valid PDF when the range holds nothing', async () => {
    const { buf } = await render(computeChannelSalesAnalytics([]))
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(buf.length).toBeGreaterThan(500)
  })

  it('names the file for the city when one is selected', () => {
    const rows = real()
    const a = computeChannelSalesAnalytics(rows, rows)
    expect(channelSalesPdfFilename(a, 'BLR')).toBe('channel-sales-2026-08-01_2026-08-31-blr.pdf')
    expect(channelSalesPdfFilename(a, 'BENGALURU', 'blinkit')).toBe('channel-sales-blinkit-2026-08-01_2026-08-31-bengaluru.pdf')
  })
})
