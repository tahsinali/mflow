import PoDraft from '../models/PoDraft'
import { aggregatePoLines, runPoNumber } from './poRun'

// POs are no longer batched (Tahsin 2026-11-20): every PO is its own Sales Order with its own ship date. A batch made
// before then comes apart one PO at a time — moving one PO's ship day splits it out first, so it moves alone.

const plain = (x: any) => (x?.toObject ? x.toObject() : { ...x })
const strip = ({ _id, jobId, ...rest }: any) => rest

/** The run's determined lines for some of its member POs: same mapping per client SKU, quantities summed again. */
function linesFor(determined: any[], members: any[]) {
  const bySku = new Map(determined.map(l => [l.clientSku as string, strip(plain(l))]))
  return aggregatePoLines(members.map(m => ({ lines: (m.lines ?? []).map(plain) })))
    .map(a => ({ ...(bySku.get(a.clientSku) ?? { clientSku: a.clientSku, description: a.description }), qty: a.qty }))
    .filter(l => l.qty > 0)
}

/** Take one PO out of a multi-PO run into its own Sales Order (same status, date, client). Returns the draft that now
 *  holds the PO: the run itself when it has only that PO. Throws 'has_jobs' for a legacy run with production jobs. */
export async function splitPoOut(orgId: string, draftId: string, poNumber: string, clientGstin: string, uid: string) {
  const run = await PoDraft.findOne({ _id: draftId, orgId })
  if (!run) throw new Error('not_found')
  const members = ((run.get('sourcePos') as any[]) ?? []).map(plain)
  const i = members.findIndex(m => m.poNumber === poNumber && (m.clientGstin ?? run.get('clientGstin')) === clientGstin)
  if (i < 0) throw new Error('not_found')
  if (members.length < 2) return run
  if (((run.get('createdJobIds') as any[]) ?? []).length) throw new Error('has_jobs')

  const me = members[i], rest = members.filter((_, j) => j !== i)
  const determined = (run.get('lines') as any[]) ?? []
  const revisions = ((run.get('revisions') as any[]) ?? []).map(plain)
  const restLines = linesFor(determined, rest), myLines = linesFor(determined, [me])

  run.set({ sourcePos: rest, lines: restLines, poNumber: runPoNumber(rest), revisions: revisions.filter(r => r.poNumber !== poNumber) })
  run.markModified('sourcePos'); run.markModified('lines'); run.markModified('revisions')
  await run.save()
  try {
    return await PoDraft.create({
      orgId, source: run.get('source'), status: run.get('status'), statusBeforeClose: run.get('statusBeforeClose'),
      poNumber, clientName: run.get('clientName'), clientGstin: run.get('clientGstin'),
      parsedDispatchDate: me.parsedDispatchDate, parsedExpiryDate: me.parsedExpiryDate, parsedPoDate: me.parsedPoDate,
      dispatchTargetDate: run.get('dispatchTargetDate'), poExpiryDate: me.parsedExpiryDate ?? run.get('poExpiryDate'),
      rush: run.get('rush'), targetMoved: run.get('targetMoved'), bufferUntil: run.get('bufferUntil'),
      sourcePos: [me], revisions: revisions.filter(r => r.poNumber === poNumber), lines: myLines,
      createdBy: uid,
    })
  } catch (err) {
    // Put the PO back rather than lose it.
    run.set({ sourcePos: members, lines: determined.map(l => strip(plain(l))), poNumber: runPoNumber(members), revisions })
    run.markModified('sourcePos'); run.markModified('lines'); run.markModified('revisions')
    await run.save()
    throw err
  }
}
