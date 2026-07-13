import type { Task } from '../types'

// The pack-label details the QM releases and the packer applies: batch code, packing date, best-by
// (derived expiry) AND shelf-life days — some products print the date, others the shelf life — plus
// MRP. Shown wherever a packer/QM acts on the batch code: the sample-photo approval steps (so the
// packer knows what to apply before sending for approval) and mass coding.
const fmtDate = (d?: string) =>
  d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }) : null

export default function BatchCodeInfo({ job }: { job: Task['jobId'] }) {
  const code = job?.batchCode
  const packing = fmtDate(job?.packingDate)
  const expiry = fmtDate(job?.expiryDate)
  const shelfLife = job?.shelfLifeDays
  const mrp = job?.mrp
  if (!code && !packing && !expiry && shelfLife == null && mrp == null) return null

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
      {(packing || expiry || shelfLife != null || mrp != null) && (
        <div className="flex flex-wrap gap-1.5">
          {packing && <span className={pill}>Packed: <b className="text-gray-800">{packing}</b></span>}
          {/* Some products print the best-by (expiry) date, others the shelf life — show both so the
              packer prints whichever this product needs. */}
          {expiry && <span className={pill}>Best by: <b className="text-gray-800">{expiry}</b></span>}
          {shelfLife != null && <span className={pill}>Shelf life: <b className="text-gray-800">{shelfLife} days</b></span>}
          {mrp != null && <span className={pill}>MRP: <b className="text-gray-800">₹{mrp}</b></span>}
        </div>
      )}
    </div>
  )
}
