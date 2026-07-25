import fs from 'fs'
import sharp from 'sharp'
import { streamTracePdf } from './services/tracePdf'

// Render a trace PDF with the new Mill Environment section + downscaled photos.
async function main() {
  const big = await sharp({ create: { width: 2400, height: 1800, channels: 3, background: { r: 190, g: 140, b: 90 } } })
    .jpeg({ quality: 92 }).toBuffer()
  const small = await sharp(big).resize(600, 600, { fit: 'inside' }).jpeg({ quality: 80 }).toBuffer()
  console.log(`source ${Math.round(big.length / 1024)}KB -> downscaled ${Math.round(small.length / 1024)}KB`)

  const urls = Array.from({ length: 9 }, (_, i) => `https://storage.googleapis.com/p${i}.jpg`)
  const bytes = new Map(urls.map(u => [u, small]))
  const win = { from: new Date('2026-07-14T06:40:00Z'), to: new Date('2026-07-14T17:05:00Z') }
  const ph = (n: number) => urls.slice(n, n + 2).map(url => ({ url }))

  const trace: any = {
    company: { legalName: 'MillStory Foods Pvt Ltd' },
    job: { product: 'Sharbati Atta 5kg', batchCode: 'SHB14J6', shortId: 'SH-24', qty: 500, unit: 'kg', status: 'completed' },
    grain: { variety: 'sharbati', lots: [{ lotId: 'GRN-SH-002', kg: 500, supplierBatchRef: 'V-9', vendorName: 'Vendor A', receivedAt: new Date(),
      inspection: { moisture: 11.6, foreignMatter: 0.22, result: 'pass', inspectedByName: 'Vedika', inspectedAt: new Date(),
        photos: [{ url: urls[0], tag: 'moisture' }, { url: urls[1], tag: 'foreignMatter' }] } }] },
    whiteLabelSource: [], millRuns: [], subLots: [], materialUsage: [], flourDraws: [], dispatches: [],
    flags: { system: [], stockVariety: [] },
    timeline: [{ taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager', assignedToName: 'Vedika',
      status: 'done', startedAt: new Date(), completedAt: new Date(),
      completionData: { moisture: 12.4, ash: 0.81, result: 'pass',
        appearance: 'Even golden colour', aroma: 'Clean nutty aroma', tearability: 'Tears cleanly',
        mouthfeel: 'Soft, not gritty', taste: 'Mild sweet nutty' } }],
    millEnvironment: {
      window: win,
      inWindow: [
        { type: 'hygiene', performedAt: new Date('2026-07-14T06:15:00Z'), target: 'Pre-production line clean', result: 'ok',
          performedByName: 'Raja', externalPerformer: '', notes: 'Sieve body, mesh and collection tray cleared.', photos: ph(2) },
        { type: 'maintenance', performedAt: new Date('2026-07-14T09:20:00Z'), target: 'Metal detector calibration', result: 'ok',
          performedByName: 'Vedika', externalPerformer: '', notes: 'Fe 2.0 / NFe 2.5 / SS 3.0 all rejected.', photos: ph(4) },
        { type: 'hygiene', performedAt: new Date('2026-07-14T17:30:00Z'), target: 'End-of-day wash', result: 'fail',
          performedByName: 'Raja', externalPerformer: '', notes: 'Drain slow — reported.', photos: [] },
      ],
      prior: [
        { type: 'maintenance', performedAt: new Date('2026-07-02T10:00:00Z'), target: 'Mill 4 stone dressing', result: 'ok',
          performedByName: 'Miller', externalPerformer: '', notes: '', photos: [], daysBeforeWindow: 11 },
        { type: 'pest', performedAt: new Date('2026-07-08T09:00:00Z'), target: 'Perimeter bait check', result: 'ok',
          performedByName: '', externalPerformer: 'PestGuard — R. Kumar', notes: 'No activity found.', photos: ph(6), daysBeforeWindow: 5 },
      ],
    },
  }

  const out = fs.createWriteStream('/tmp/trace-millenv.pdf')
  streamTracePdf(Object.assign(out, { setHeader: () => {} }) as any, trace, bytes as any)
  out.on('finish', () => {
    const size = fs.statSync('/tmp/trace-millenv.pdf').size
    console.log(`OK pdf=${Math.round(size / 1024)}KB header=${fs.readFileSync('/tmp/trace-millenv.pdf').subarray(0, 5).toString()}`)
  })
}
main().catch(e => { console.error('FAIL', e.message); process.exit(1) })
