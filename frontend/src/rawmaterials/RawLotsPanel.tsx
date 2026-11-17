import { useEffect, useState } from 'react'
import { getLots, closeLot, type GrainLot, type LotStatus } from './api'
import { useAuth } from '../auth/AuthContext'
import { LotInspection } from './LotInspection'
import { toCsv, downloadCsv, csvStamp, kg2, CsvButton } from '../lib/csv'
import { expiryLevel, expiryLabel, EXPIRY_PILL } from '../lib/expiry'

// Grain lots: provenance, QC inspection, expiry and manual close. Moved off the retired Raw Materials Stock page onto
// Stock Levels & Config (Tahsin 2026-11-17). `onChanged` lets the page refresh its on-hand after a close / inspection.
function LotPill({ status }: { status: LotStatus }) {
  const map: Record<LotStatus, string> = {
    open: 'bg-good-soft text-good', exhausted: 'bg-surface-alt text-ink-soft',
    closed: 'bg-surface-alt text-ink-faint', quarantined: 'bg-warn-soft text-warn',
  }
  return <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${map[status]}`}>{status}</span>
}

export default function RawLotsPanel({ refreshKey, onChanged }: { refreshKey?: number; onChanged?: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [lots, setLots] = useState<GrainLot[]>([])
  const [warnDays, setWarnDays] = useState(14)
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const load = async () => {
    try {
      const l = await getLots(undefined, 'category=grain')
      setLots(l.items)
      if (l.expiryWarnDays != null) setWarnDays(l.expiryWarnDays)
    } catch { setErr("Couldn't load lots.") }
  }
  useEffect(() => { load() }, [refreshKey])
  const done = async () => { await load(); onChanged?.() }

  const onClose = async (id: string) => {
    setErr(null)
    setSaving(true)
    try { await closeLot(id, 'manual close'); await done() }
    catch { setErr("Couldn't close lot.") }
    finally { setSaving(false) }
  }
  const exportLotsCsv = () => {
    const csv = toCsv(lots, [
      { header: 'Lot ID', value: l => l.lotId },
      { header: 'Material', value: l => l.materialName },
      { header: 'Variety', value: l => l.varietyKey ?? '' },
      { header: 'Qty Received', value: l => kg2(l.qtyReceived) },
      { header: 'Remaining', value: l => kg2(l.remaining) },
      { header: 'Status', value: l => l.status },
      { header: 'Supplier Batch Ref', value: l => l.supplierBatchRef ?? '' },
      { header: 'QC Result', value: l => l.qc?.result ?? '' },
      { header: 'Vendor', value: l => l.vendorName ?? '' },
      { header: 'Received', value: l => l.receivedAt?.slice(0, 10) ?? '' },
      { header: 'Inspected', value: l => l.inspectedAt?.slice(0, 10) ?? '' },
      { header: 'Expiry', value: l => l.expiresAt?.slice(0, 10) ?? '' },
    ])
    downloadCsv(`raw-materials-lots-${csvStamp()}.csv`, csv)
  }

  return (
      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-xs font-medium text-ink-soft">Lots</p>
          <CsvButton onClick={exportLotsCsv} label="Lots CSV" disabled={lots.length === 0} />
        </div>
        {err && <p className="text-xs text-bad">{err}</p>}
        {lots.length === 0 && <p className="text-sm text-ink-faint">No lots yet.</p>}
        {lots.map(l => {
          const exLevel = expiryLevel(l.expiresAt, warnDays)
          return (
          <div key={l._id} className="py-2 border-t first:border-t-0">
            <div className="flex justify-between items-center">
              <div>
                <p className="text-sm font-medium text-ink">{l.lotId} <span className="text-xs text-ink-faint">{l.materialName}</span></p>
                <p className="text-[11px] text-ink-faint">
                  recv {Math.round(l.qtyReceived)} · remaining {Math.round(l.remaining)}
                  {l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                  {l.qc?.moisture != null ? ` · moist ${l.qc.moisture}` : ''}
                  {l.qc?.foreignMatter != null ? ` · foreign ${l.qc.foreignMatter}` : ''}
                </p>
                {/* Provenance the original /raw-materials page never surfaced despite shipping it. */}
                <p className="text-[11px] text-ink-faint">
                  {l.vendorName ? `vendor ${l.vendorName}` : 'vendor —'}
                  {l.receivedAt ? ` · inwarded ${l.receivedAt.slice(0, 10)}` : ''}
                  {l.inspectedAt ? ` · inspected ${l.inspectedAt.slice(0, 10)}${l.inspectedByName ? ` by ${l.inspectedByName}` : ''}` : ''}
                  {` · expiry ${l.expiresAt ? l.expiresAt.slice(0, 10) : '—'}`}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {exLevel && exLevel !== 'ok' && (
                  <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${EXPIRY_PILL[exLevel]}`}>{expiryLabel(l.expiresAt, exLevel)}</span>
                )}
                <LotPill status={l.status} />
                {l.status === 'open' && (
                  <button onClick={() => onClose(l._id)} disabled={saving} className="text-xs text-bad disabled:opacity-40">Close</button>
                )}
              </div>
            </div>
            <LotInspection lot={l} orgId={orgId} onDone={done} />
          </div>
          )
        })}
      </div>
  )
}
