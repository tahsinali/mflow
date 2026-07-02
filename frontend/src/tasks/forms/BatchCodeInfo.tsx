import type { Task } from '../types'

// The four pack-label details the QM releases and the packer applies: batch code, packing date,
// expiry (derived), MRP. Shown wherever a packer/QM acts on the batch code — the sample-photo
// approval steps (so the packer knows what to apply before sending for approval) and mass coding.
const fmtDate = (d?: string) =>
  d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : null

export default function BatchCodeInfo({ job }: { job: Task['jobId'] }) {
  const code = job?.batchCode
  const packing = fmtDate(job?.packingDate)
  const expiry = fmtDate(job?.expiryDate)
  const mrp = job?.mrp
  if (!code && !packing && !expiry && mrp == null) return null

  const pill = 'text-[11px] text-gray-600 bg-white rounded-md px-2 py-1 shadow-sm'
  const sku = job?.skuShortLabel || job?.product
  return (
    <div className="space-y-1.5">
      {(sku || job?.clientSku) && (
        <p className="text-[11px] font-semibold text-gray-800 bg-white rounded-md px-2 py-1 shadow-sm">
          {sku}{job?.clientSku ? ` · ${job.clientSku}` : ''}
        </p>
      )}
      {code && <p className="text-[11px] text-gray-500 bg-white rounded-md px-2 py-1 shadow-sm">Code to apply: <b className="text-gray-800">{code}</b></p>}
      {(packing || expiry || mrp != null) && (
        <div className="flex flex-wrap gap-1.5">
          {packing && <span className={pill}>Packed: <b className="text-gray-800">{packing}</b></span>}
          {expiry && <span className={pill}>Expiry: <b className="text-gray-800">{expiry}</b></span>}
          {mrp != null && <span className={pill}>MRP: <b className="text-gray-800">₹{mrp}</b></span>}
        </div>
      )}
    </div>
  )
}
