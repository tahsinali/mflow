import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import request from 'supertest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import { createApp } from './app'
import ChannelSale from './models/ChannelSale'
import BlinkitSession from './models/BlinkitSession'
import BlinkitStock from './models/BlinkitStock'
import { parseBlinkitSalesCsv } from './services/blinkitSalesParse'
import { buildPulseFacts, pulseEmail, runBlinkitPulse, type PulseSale } from './services/blinkitPulse'
import { __setPortalTestHooks } from './services/blinkitPortal'
import { extractOtp, processInboundBlinkitOtp } from './services/inboundBlinkitOtp'
import { seal, open } from './services/secretBox'

const CSV = readFileSync(join(__dirname, 'test/fixtures', 'blinkit-sales-2026-11-01_10.csv'), 'utf8')
const day = (s: string) => new Date(`${s}T00:00:00.000Z`)

describe('Blinkit sales CSV', () => {
  it('reads the real 1–10 Nov report: every row, units and MRP value intact', () => {
    const p = parseBlinkitSalesCsv(CSV)
    expect(p.rejected).toEqual([])
    expect(p.rows).toHaveLength(148)
    expect(p.rows.reduce((s, r) => s + r.units, 0)).toBe(262)
    expect(p.rows.reduce((s, r) => s + r.gmv, 0)).toBe(47649)
    expect(new Set(p.rows.map(r => r.channelSku)).size).toBe(33)
    expect(p.window).toEqual({ from: day('2026-11-01'), to: day('2026-11-10') })
    expect(p.rows[0]).toMatchObject({ channelSku: '10322831', city: 'BENGALURU', brand: 'Mill Story' })
    expect(p.categories.size).toBe(33)
    expect(p.categories.get('10322831')).toBe('Dry Fruits, Masala & Oil')   // quoted, comma inside
  })

  it('names a missing column instead of loading half a report', () => {
    expect(() => parseBlinkitSalesCsv('item_id,item_name,city_name,date,mrp\n1,a,B,2026-11-01,10')).toThrow('missing_columns:qty_sold')
  })
})

describe('OTP extraction', () => {
  it.each([
    ['Your OTP for PartnersBiz login is 482913. Valid for 10 minutes.', '482913'],
    ['Use verification code: 0721 to sign in', '0721'],
    ['Hello,\n\n  559012\n\nThis code expires soon. © 2026 Blinkit', '559012'],
  ])('finds the code in %j', (text, code) => expect(extractOtp(text)).toBe(code))

  it('refuses to guess between two bare numbers', () => {
    expect(extractOtp('Ref 123456 and 654321')).toBeNull()
  })

  it('takes the number next to the OTP wording over an order number elsewhere', () => {
    expect(extractOtp('Order 778899 shipped.\n\nYour login OTP: 4521')).toBe('4521')
  })
})

describe('pulse facts', () => {
  const sale = (d: string, sku: string, units: number, city = 'BENGALURU'): PulseSale =>
    ({ saleDate: day(d), channelSku: sku, productName: `Item ${sku}`, city, units, gmv: units * 100 })

  it('ranks the week, counts items sold and reads stock by city', () => {
    const sales: PulseSale[] = []
    // A: steady 2/day for 35 days. B: 3/day until a week ago, then nothing. C: only this week.
    for (let i = 0; i < 35; i++) {
      const d = new Date(day('2026-11-10').getTime() - i * 86400000).toISOString().slice(0, 10)
      sales.push(sale(d, 'A', 2))
      if (i >= 7) sales.push(sale(d, 'B', 3))
      if (i < 7) sales.push(sale(d, 'C', 1))
      if (i < 3) sales.push(sale(d, 'D', 1))   // sells, but Blinkit has no stock row for it
    }
    const f = buildPulseFacts({
      asOf: '2026-11-10', stockDay: '2026-11-11', sales,
      stock: [
        { facilityName: 'Bengaluru B5 - Feeder Warehouse', itemId: 'A', itemName: 'A', backendQty: 10, frontendQty: 2 },   // 12 units / 2 a day = 6 days
        { facilityName: 'Hyderabad H3 - Feeder Warehouse', itemId: 'A', itemName: 'A', backendQty: 500, frontendQty: 500 }, // other city — ignored
        { facilityName: 'Bengaluru B5 - Feeder Warehouse', itemId: 'C', itemName: 'C', backendQty: 30, frontendQty: 0 },
        { facilityName: 'Bengaluru B5 - Feeder Warehouse', itemId: 'B', itemName: 'B', backendQty: 0, frontendQty: 0 },
      ],
    })
    expect(f.week).toMatchObject({ from: '2026-11-04', to: '2026-11-10', units: 24, prevUnits: 35 })
    expect(f.top.map(t => t.itemId)).toEqual(['A', 'C', 'D'])
    // Day by day, oldest first, each against the same weekday a week earlier.
    expect(f.days).toHaveLength(7)
    expect(f.days[0]).toEqual({ day: '2026-11-04', units: 3, prevDay: '2026-10-28', prevUnits: 5 })
    expect(f.days[6]).toEqual({ day: '2026-11-10', units: 4, prevDay: '2026-11-03', prevUnits: 5 })
    expect(f.days.reduce((n, d) => n + d.units, 0)).toBe(f.week.units)
    expect(f.days.reduce((n, d) => n + d.prevUnits, 0)).toBe(f.week.prevUnits)
    expect(f.itemsSold).toBe(3)
    // B sold inside the last 14 days and Blinkit lists it at 0 — likely WHY it stopped — so it leads.
    expect(f.stock.map(s => [s.itemId, s.issue])).toEqual([['B', 'out'], ['C', 'shelves_empty'], ['A', 'low']])
    expect(f.stock.find(s => s.itemId === 'A')!.coverDays).toBe(6)
    // Missing from the stock data is unknown, not zero.
    expect(f.notTracked).toEqual([{ name: 'Item D', city: 'BENGALURU' }])
  })

  it('splits both weeks by Blinkit category; an item missing from the map is Uncategorised', () => {
    const f = buildPulseFacts({
      asOf: '2026-11-10', stockDay: null, stock: [],
      categoryOf: new Map([['A', 'Atta, Rice & Dal'], ['B', 'Instant & Frozen Food']]),
      sales: [sale('2026-11-10', 'A', 5), sale('2026-11-02', 'A', 2), sale('2026-11-04', 'B', 1), sale('2026-11-03', 'B', 4), sale('2026-11-09', 'Z', 1), sale('2026-10-20', 'A', 50)],
    })
    expect(f.categories).toEqual([
      { name: 'Atta, Rice & Dal', units: 5, prevUnits: 2, gmv: 500, prevGmv: 200 },
      { name: 'Instant & Frozen Food', units: 1, prevUnits: 4, gmv: 100, prevGmv: 400 },
      { name: 'Uncategorised', units: 1, prevUnits: 0, gmv: 100, prevGmv: 0 },
    ])
    const m = pulseEmail(f)
    expect(m.text).toContain('Atta, Rice & Dal: 5 units vs 2 (+150%), ₹500 vs ₹200 (+150%)')
    expect(m.text).toContain('Total: 7 units vs 6 (+17%)')
    expect(m.text.indexOf('BY CATEGORY')).toBeLessThan(m.text.indexOf('TOP SELLERS'))
    expect(m.html).toContain('Atta, Rice &amp; Dal')
  })

  it('splits yesterday by region against each region\'s average day of the 7 before, and lists the biggest drops', () => {
    const sales: PulseSale[] = []
    for (let i = 1; i <= 7; i++) {
      const d = new Date(day('2026-11-10').getTime() - i * 86400000).toISOString().slice(0, 10)
      sales.push(sale(d, 'A', 2), sale(d, 'H', 1, 'HYDERABAD'))   // Bangalore 2 a day, Hyderabad 1 a day
    }
    sales.push(sale('2026-11-10', 'A', 5), sale('2026-11-10', 'H', 1, 'HYDERABAD'), sale('2026-11-02', 'A', 99))   // 8 back: outside the average
    const f = buildPulseFacts({ asOf: '2026-11-10', stockDay: null, stock: [], sales })
    expect(f.regions).toEqual([
      { city: 'BENGALURU', units: 5, gmv: 500, avgUnits: 2, avgGmv: 200 },
      { city: 'HYDERABAD', units: 1, gmv: 100, avgUnits: 1, avgGmv: 100 },
    ])
    const m = pulseEmail(f)
    expect(m.text).toContain('Bengaluru: 5 units vs 2 a day (+150%), ₹500 vs ₹200 (+150%)')
    expect(m.text).toContain('Hyderabad: 1 units vs 1 a day (+0%)')
    expect(m.text).toContain('Total: 6 units vs 3 a day (+100%)')
    // Drops, last 7 days vs the 7 before: P 10 → 0 (−10), Q 8 → 3 (−5), R 4 → 1 (−3), S 2 → 1 (−1), T rose.
    const d = buildPulseFacts({ asOf: '2026-11-10', stockDay: null, stock: [], sales: [sale('2026-10-30', 'P', 10), sale('2026-10-30', 'Q', 8), sale('2026-11-09', 'Q', 3),
      sale('2026-10-30', 'R', 4), sale('2026-11-09', 'R', 1), sale('2026-10-30', 'S', 2), sale('2026-11-09', 'S', 1), sale('2026-10-30', 'T', 1), sale('2026-11-09', 'T', 5)] })
    expect(d.drops.map(x => [x.itemId, x.units, x.prevUnits])).toEqual([['P', 0, 10], ['Q', 3, 8], ['R', 1, 4]])
    expect(pulseEmail(d).text).toContain('1. Item P: 0 units (week before 10), −10 (-100%)')
    // Region first, then the rest; drops right after top sellers.
    expect(m.text.indexOf('BY REGION')).toBeLessThan(m.text.indexOf('DAY BY DAY'))
    expect(m.text.indexOf('TOP SELLERS')).toBeLessThan(m.text.indexOf('BIGGEST DROPS'))
  })

  it('writes the email: stock first, MRP value labelled, HTML escaped', () => {
    const f = buildPulseFacts({ asOf: '2026-11-10', stockDay: null, stock: [], sales: [sale('2026-11-10', '<x>', 4)] })
    const m = pulseEmail(f, [], { stockAlerts: true })
    expect(m.subject).toBe('Blinkit pulse — 4 Nov–10 Nov: 4 units (new vs week before)')
    expect(m.text.indexOf('STOCK')).toBeLessThan(m.text.indexOf('TOP SELLERS'))
    expect(m.text).toContain('not Mill Story revenue')
    expect(m.html).toContain('Item &lt;x&gt;')
    // Off by default — Blinkit's stock report can miss its gourmet dark stores.
    expect(pulseEmail(f).text).not.toContain('STOCK')
    expect(m.text).not.toContain('FALLING')
    // The total line covers every item, with the week before beside it.
    expect(m.text).toContain('Total — all 1 items sold: 4 units (week before 0), ₹400 (new)')
    // Day-by-day names the weekday once (the week-before date is the same weekday) and sits above Top sellers.
    expect(m.text).toContain('Tue 10 Nov: 4 units vs 0 on 3 Nov (new)')
    expect(m.text).toContain('Wed 4 Nov: 0 units vs 0 on 28 Oct (—)')
    expect(m.text).toContain('Total — 7 days: 4 units vs 0 (new)')
    expect(m.text.indexOf('DAY BY DAY')).toBeLessThan(m.text.indexOf('TOP SELLERS'))
  })
})

// ── The whole run, against a fake portal ─────────────────────────────────────────────────────────────

type Call = { url: string; method: string; body: string; headers: Record<string, string> }
function fakePortal(opts: { rotate?: 'ok' | 'unauthorized'; otpCode?: string } = {}) {
  const calls: Call[] = []
  const emails: any[] = []
  let reportState = 'running'
  let reportId = 899   // the portal numbers every request afresh
  const fn = vi.fn(async (input: any, init: any = {}) => {
    const url = String(input)
    const method = init.method ?? 'GET'
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]))
    calls.push({ url, method, body: String(init.body ?? ''), headers })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
    const path = url.replace('https://partnersbiz.com', '')
    if (url === 'https://api.resend.com/emails') { emails.push(JSON.parse(init.body)); return json({ id: 'e1' }) }
    if (url.startsWith('https://api.resend.com/emails/receiving/')) return json({ text: `Your OTP is ${opts.otpCode ?? '111222'}` })
    if (path === '/auth/api/v1/tokens/rotate') return opts.rotate === 'unauthorized' ? json({}, 401) : json({ access_token: 'acc-2', refresh_token: 'ref-2', access_token_expiry: 86400 })
    if (path === '/auth/api/v1/email/send_otp') return json({ status: 'ok' })
    if (path === '/auth/api/v1/email/verify_otp') {
      return new URLSearchParams(init.body).get('verify_code') === (opts.otpCode ?? '111222')
        ? json({ access_token: 'acc-otp', refresh_token: 'ref-otp', access_token_expiry: 86400 }) : json({}, 401)
    }
    if (path === '/v1/get-user-entities/') return json({ data: { data: { entities: [
      { id: 130311, type: 'vendor', external_id: 522010 }, { id: 50895, type: 'manufacturer', external_id: 13786 }] } } })
    if (path === '/v1/reports/sales-details-excel/') { reportState = 'running'; reportId++; return json({ status: 1 }) }
    if (path === '/v1/report-requests/') {
      const f = JSON.parse(calls.filter(c => c.url.endsWith('/sales-details-excel/')).pop()?.body || '{"filters":{}}').filters
      const mine = calls.some(c => c.url.endsWith('/sales-details-excel/'))
        ? [{ id: reportId, type: 'Sales Details Excel', state: reportState, comments: { filters: f } }] : []
      reportState = 'success'   // ready on the next poll
      return json({ data: { reports: [...mine, { id: 1, type: 'Sales Details Excel', state: 'success', comments: { filters: {} } }] } })
    }
    if (path === `/v1/report-requests/download//${reportId}/`) return json({ data: { download_url: 'https://s3.example/sales.csv?sig=x' } })
    if (url === 'https://s3.example/sales.csv?sig=x') return new Response(CSV, { status: 200 })
    if (path === '/v1/get-soh-details/') return json({ data: { total_count: 1, data: [
      { backend_facility_id: 7, backend_facility_name: 'Bengaluru B5 - Feeder Warehouse', item_id: 10268131, item_name: 'Pancake', backend_inv_qty: 0, frontend_inv_qty: 0, created_at: '2026-11-11' }] } })
    return json({ error: 'unexpected ' + path }, 404)
  })
  return { fn, calls, emails }
}

// A fake clock for the portal's waits: each sleep moves time on, so a 2-minute wait takes no time.
let fakeT = 0
const fastClock = (onSleep?: () => Promise<void>) => __setPortalTestHooks({ now: () => fakeT, sleep: async ms => { fakeT += ms; await onSleep?.() } })

describe('daily run', () => {
  const NOW = new Date('2026-11-11T02:30:00Z')   // 8:00 IST
  beforeAll(async () => {
    await connectDB()
    process.env.BLINKIT_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64')
    process.env.RESEND_API_KEY = 'test-key'
  })
  afterEach(() => { vi.unstubAllGlobals() })

  async function enabledOrg(stockAlerts = true) {
    return makeOrg(undefined, { settings: { blinkitPulse: {
      enabled: true, stockAlerts, loginEmail: 'shobhit@millstory.in', otpAddress: 'blinkit-otp@in.example', otpSenders: ['noreply@partnersbiz.com'], recipients: ['shobhit@millstory.in'],
    } } })
  }

  it('rotates the saved login, files sales + stock, and emails the pulse', async () => {
    const org = await enabledOrg()
    await BlinkitSession.create({ orgId: org, accessTokenEnc: seal('acc-1'), refreshTokenEnc: seal('ref-1'), entityId: '50895', entityType: 'manufacturer', vendorId: '13786' })
    const p = fakePortal()
    vi.stubGlobal('fetch', p.fn)
    fastClock()

    const r = await runBlinkitPulse(org, { now: NOW })
    expect(r).toMatchObject({ status: 'sent', loggedIn: false, inserted: 148, stockRows: 1 })

    // Asked for the 35 days ending yesterday (IST), with the entity headers the portal needs.
    const req = p.calls.find(c => c.url.endsWith('/sales-details-excel/'))!
    expect(JSON.parse(req.body)).toEqual({ filters: { created_at__gte: '2026-10-07', created_at__lte: '2026-11-10' } })
    expect(req.headers).toMatchObject({ access_token: 'acc-2', 'x-entity-id': '50895', 'x-vendor-id': '13786' })
    expect(p.calls.some(c => c.url.includes('send_otp'))).toBe(false)

    expect(await ChannelSale.countDocuments({ orgId: org, channel: 'blinkit' })).toBe(148)
    expect(await BlinkitStock.countDocuments({ orgId: org })).toBe(1)
    const s = await BlinkitSession.findOne({ orgId: org }).lean() as any
    expect(open(s.accessTokenEnc)).toBe('acc-2')
    expect(s.accessTokenEnc).not.toContain('acc-2')
    expect(s.lastPulseDay).toBe('2026-11-11')
    expect(s.runningSince).toBeNull()

    expect(p.emails).toHaveLength(1)
    expect(p.emails[0].to).toEqual(['shobhit@millstory.in'])
    expect(p.emails[0].text).toContain('Out of stock')   // the pancake mix sold and has 0 in Bengaluru (alerts on)

    // Same day again: nothing re-sent. force=1 re-sends, and the overlapping CSV adds no rows.
    expect((await runBlinkitPulse(org, { now: NOW })).reason).toBe('already_sent_today')
    const again = await runBlinkitPulse(org, { now: NOW, force: true })
    expect(again).toMatchObject({ status: 'sent', inserted: 0 })
    expect(await ChannelSale.countDocuments({ orgId: org, channel: 'blinkit' })).toBe(148)
  })

  it('logs in with the forwarded OTP when the saved login is refused', async () => {
    const org = await enabledOrg(false)
    await BlinkitSession.create({ orgId: org, accessTokenEnc: seal('old'), refreshTokenEnc: seal('old'), entityId: '1', entityType: 'manufacturer', vendorId: '1' })
    const p = fakePortal({ rotate: 'unauthorized', otpCode: '482913' })
    vi.stubGlobal('fetch', p.fn)
    // While the run waits, the OTP email arrives through the inbound webhook.
    let delivered = false
    fastClock(async () => {
      if (delivered) return
      delivered = true
      const out = await processInboundBlinkitOtp({ emailId: 'm1', from: 'PartnersBiz <noreply@partnersbiz.com>', to: ['blinkit-otp@in.example'], subject: 'Login OTP' })
      expect(out).toEqual({ status: 'stored', reason: 'ok' })
    })

    const r = await runBlinkitPulse(org, { now: NOW })
    expect(r).toMatchObject({ status: 'sent', loggedIn: true })
    // Stock alerts off: stock is still filed, but the email says nothing about it.
    expect(await BlinkitStock.countDocuments({ orgId: org })).toBe(1)
    expect(p.emails[0].text).not.toContain('STOCK')
    const verify = p.calls.find(c => c.url.includes('verify_otp'))!
    expect(new URLSearchParams(verify.body).get('verify_code')).toBe('482913')
    const s = await BlinkitSession.findOne({ orgId: org }).lean() as any
    expect(open(s.refreshTokenEnc)).toBe('ref-otp')
    expect(s.entityId).toBe('50895')               // re-read from the portal on login
    expect(s.pendingOtp.code).toBeNull()            // spent
  })

  it('tells the recipients when the OTP never arrives, and ignores mail from anyone else', async () => {
    const org = await enabledOrg()
    const p = fakePortal()
    vi.stubGlobal('fetch', p.fn)
    // A stranger's mail to the OTP address is turned away and plants nothing.
    expect(await processInboundBlinkitOtp({ emailId: 'm2', from: 'x@evil.example', to: ['blinkit-otp@in.example'], subject: 'OTP 999999' }))
      .toEqual({ status: 'rejected', reason: 'sender_not_allowed' })
    fastClock()
    const r = await runBlinkitPulse(org, { now: NOW })
    expect(r).toEqual({ orgId: org, status: 'failed', reason: 'otp_not_received' })
    expect(p.calls.filter(c => c.url.includes('send_otp'))).toHaveLength(1)
    expect(p.calls.some(c => c.url.includes('verify_otp'))).toBe(false)
    expect(p.emails[0].subject).toBe("Blinkit pulse didn't run — 2026-11-11")
    expect(p.emails[0].text).toContain('Gmail filter')
    const s = await BlinkitSession.findOne({ orgId: org }).lean() as any
    expect(s.lastRun).toMatchObject({ status: 'failed', reason: 'otp_not_received' })
    expect(s.runningSince).toBeNull()
  })
})

describe('routes', () => {
  beforeAll(async () => { await connectDB() })
  beforeEach(() => fastClock())

  it('only a plant manager (or the cron secret) can run it; status never shows tokens', async () => {
    const org = await makeOrg()
    await BlinkitSession.create({ orgId: org, accessTokenEnc: 'v1.secret', refreshTokenEnc: 'v1.secret', entityId: '1' })
    expect((await as({ roles: ['ops_manager'], orgId: org }).post('/api/blinkit-pulse/run')).status).toBe(403)
    const st = await as({ roles: ['plant_manager'], orgId: org }).get('/api/blinkit-pulse/status')
    expect(st.status).toBe(200)
    expect(JSON.stringify(st.body)).not.toContain('secret')
    // Not enabled for this org → the run is a no-op, not an error.
    expect((await as({ roles: ['plant_manager'], orgId: org }).post('/api/blinkit-pulse/run')).body)
      .toEqual({ orgId: org, status: 'skipped', reason: 'disabled' })

    process.env.CRON_SECRET = 'cron-test'
    const cron = await request(createApp()).post('/api/blinkit-pulse/run').set('x-cron-secret', 'cron-test')
    expect(cron.status).toBe(200)
    expect(Array.isArray(cron.body.results)).toBe(true)
    expect((await request(createApp()).post('/api/blinkit-pulse/run').set('x-cron-secret', 'wrong')).status).toBe(401)
  })
})
