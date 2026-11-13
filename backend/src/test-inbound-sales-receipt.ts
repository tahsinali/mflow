import { describe, expect, it } from 'vitest'
import { salesReceiptContent } from './services/inboundSales'

const evt = { from: 'chirag.jain@firstclub.co.in', subject: 'MILL STORY MTD Report' }

describe('channel-sales receipt email', () => {
  it('says what loaded and which days it covers', () => {
    const c = salesReceiptContent({
      status: 'committed', reason: 'ingested', channel: 'firstclub', inserted: 120, unchanged: 744, updated: 0,
      window: { from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-10-25T00:00:00Z') }, rowsSkipped: 0,
    }, evt)
    expect(c.subject).toBe('Channel sales loaded — firstclub, 1 Oct 2026 to 25 Oct 2026')
    expect(c.text).toContain('120 new rows, 744 already held, 0 changed.')
    expect(c.text).not.toMatch(/could not be read/)
  })

  it('names the missing column when the report shape changes — the failure that went unseen for a month', () => {
    const c = salesReceiptContent({ status: 'rejected', reason: 'parse_failed:missing_columns:gmv', channel: 'firstclub' }, evt)
    expect(c.subject).toBe('Channel sales NOT loaded — firstclub')
    expect(c.text).toContain('no column for gmv')
    expect(c.text).toContain('chirag.jain@firstclub.co.in')
  })

  it('never relays an unknown sender\'s subject — the From header is spoofable', () => {
    const c = salesReceiptContent({ status: 'rejected', reason: 'sender_not_allowed', channel: 'firstclub' },
      { from: 'Evil <x@y.com>', subject: 'Click http://phish.example' })
    expect(c.text).toContain('not on the allowed list')
    expect(c.text).toContain('x@y.com')
    expect(c.text).not.toContain('phish')
  })

  it('escapes an allowed sender\'s subject in HTML', () => {
    const c = salesReceiptContent({ status: 'skipped', reason: 'no_csv_attachment', channel: 'firstclub' },
      { from: 'a@firstclub.co.in', subject: '<b>hi</b>' })
    expect(c.html).toContain('&lt;b&gt;hi&lt;/b&gt;')
  })

  it('spells out every column it identified by content — a guess is never silent', () => {
    const c = salesReceiptContent({
      status: 'committed', reason: 'ingested', channel: 'firstclub', inserted: 446, unchanged: 0, updated: 0,
      window: { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-10T00:00:00Z') },
      inferred: [{ field: 'channelSku', header: 'listing_ref' }],
    }, evt)
    expect(c.text).toContain('"listing_ref" as the listing id')
    expect(c.text).toMatch(/column names changed/)
  })
})
