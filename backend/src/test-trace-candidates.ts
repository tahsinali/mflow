import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { listTraceCandidates } from './services/traceAssembly'
import { makeJob } from './test/http'

// Short codes (shortId, e.g. "SH-2") wrap 1..99 and repeat over time, so one short code can name
// several jobs. listTraceCandidates powers the search box's disambiguation: it returns every job a
// typed code could mean so the UI can trace by a unique jobId instead of silently picking one.

const ORG = 'org-trace-cand'
const OTHER = 'org-trace-cand-other'

beforeAll(async () => { await connectDB() })

describe('listTraceCandidates — short-code disambiguation', () => {
  it('returns every job sharing an ambiguous short code, newest first', async () => {
    const older = await makeJob(ORG, { shortId: 'SH-2', batchCode: 'CAND-OLD', createdAt: new Date('2026-06-01') })
    const newer = await makeJob(ORG, { shortId: 'SH-2', batchCode: 'CAND-NEW', createdAt: new Date('2026-07-01') })

    const cands = await listTraceCandidates(ORG, 'SH-2')
    expect(cands).toHaveLength(2)
    // newest first, so the UI leads with the most likely-intended batch
    expect(cands[0].jobId).toBe(String(newer._id))
    expect(cands[1].jobId).toBe(String(older._id))
    expect(cands.map(c => c.batchCode).sort()).toEqual(['CAND-NEW', 'CAND-OLD'])
  })

  it('resolves a 24-hex jobId to exactly that one job', async () => {
    const a = await makeJob(ORG, { shortId: 'SH-3', batchCode: 'CAND-A' })
    await makeJob(ORG, { shortId: 'SH-3', batchCode: 'CAND-B' })
    const cands = await listTraceCandidates(ORG, String(a._id))
    expect(cands).toHaveLength(1)
    expect(cands[0].jobId).toBe(String(a._id))
  })

  it('matches batch code and PO number too (single unique batch code → one candidate)', async () => {
    await makeJob(ORG, { shortId: 'SH-4', batchCode: 'CAND-UNIQUE', poNumber: 'PO-CAND-9' })
    expect(await listTraceCandidates(ORG, 'CAND-UNIQUE')).toHaveLength(1)
    expect(await listTraceCandidates(ORG, 'PO-CAND-9')).toHaveLength(1)
  })

  it('is org-scoped — never reaches a same-code job in another org', async () => {
    await makeJob(OTHER, { shortId: 'SH-2', batchCode: 'CAND-OTHER' })
    const cands = await listTraceCandidates(OTHER, 'SH-2')
    expect(cands).toHaveLength(1)
    expect(cands[0].batchCode).toBe('CAND-OTHER')
  })

  it('returns nothing for an unknown code or blank input', async () => {
    expect(await listTraceCandidates(ORG, 'NOPE-404')).toHaveLength(0)
    expect(await listTraceCandidates(ORG, '   ')).toHaveLength(0)
  })
})
