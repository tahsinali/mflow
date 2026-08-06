import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import PoWorkbench from './PoWorkbench'
import { PO_CONFIGS, PO_KIND_META, PO_KIND_ORDER, type PoKind } from './poConfigs'
import PoHistoryTab from './PoHistoryTab'

// Consolidated PO surface: one page to raise, approve, receive and review purchase orders across every
// material type — replacing the five per-type "Add/Update Stock" pages. A type selector swaps the
// shared <PoWorkbench> config; the History tab folds in the old cross-kind Purchase History view.

type Tab = 'raise' | 'history'

interface PendingBucket { total: number; byKind: Partial<Record<PoKind, number>> }
interface PendingActions {
  canApprove: boolean; canReceive: boolean
  pendingApproval: PendingBucket; awaitingReceipt: PendingBucket
}

const KIND_CHIP: Record<PoKind, string> = {
  raw: 'bg-amber-100 text-amber-700', intermediate: 'bg-violet-100 text-violet-700',
  packing: 'bg-sky-100 text-sky-700', whitelabel: 'bg-emerald-100 text-emerald-700',
  consumable: 'bg-rose-100 text-rose-700',
}

export default function RaiseApprovePoPage() {
  const { user } = useAuth()
  const roles = useMemo(() => user?.roles ?? [], [user])

  // Types this user may raise (mirrors the backend route gate); the selector shows only these.
  const visibleKinds = useMemo(
    () => PO_KIND_ORDER.filter(k => PO_KIND_META[k].raiseRoles.some(r => roles.includes(r))),
    [roles],
  )

  // Deep-linkable: ?type=<kind> preselects the material type (from stock/invoice pages), ?tab=history
  // opens the history tab.
  const [params] = useSearchParams()
  const initialKind = PO_KIND_ORDER.find(k => k === params.get('type'))
  const [tab, setTab] = useState<Tab>(params.get('tab') === 'history' ? 'history' : 'raise')
  const [kind, setKind] = useState<PoKind>(initialKind ?? visibleKinds[0] ?? 'raw')
  const [pending, setPending] = useState<PendingActions | null>(null)

  // Keep the selection valid if the visible set resolves after auth loads.
  useEffect(() => {
    if (visibleKinds.length && !visibleKinds.includes(kind)) setKind(visibleKinds[0])
  }, [visibleKinds, kind])

  // Outstanding-action badges (org-wide, window-independent). Refetched whenever we return to this tab
  // or switch type, so acting on a PO updates the counts without a manual reload.
  useEffect(() => {
    let live = true
    apiGet<PendingActions>('/purchasing/pending')
      .then(p => { if (live) setPending(p) })
      .catch(() => { if (live) setPending(null) })
    return () => { live = false }
  }, [tab, kind])

  const pendingApprovalTotal = pending?.canApprove ? pending.pendingApproval.total : 0
  const awaitingReceiptTotal = pending?.canReceive ? pending.awaitingReceipt.total : 0
  const actionTotal = pendingApprovalTotal + awaitingReceiptTotal

  const config = PO_CONFIGS[kind]

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-3xl mx-auto space-y-4">
      <h1 className="text-lg font-semibold text-gray-900">Raise / Approve PO</h1>

      {/* main tabs */}
      <div className="flex gap-1 border-b border-gray-200">
        <TabButton on={tab === 'raise'} onClick={() => setTab('raise')}>
          Raise / Approve
          {actionTotal > 0 && (
            <span className="ml-1.5 text-[11px] bg-blue-100 text-blue-700 rounded-full px-1.5 py-0.5 tabular-nums">{actionTotal}</span>
          )}
        </TabButton>
        <TabButton on={tab === 'history'} onClick={() => setTab('history')}>PO History</TabButton>
      </div>

      {tab === 'raise' ? (
        <div className="space-y-4">
          {/* Pending-action tiles: what needs doing, by type, so a manager can jump straight to it. */}
          {(pendingApprovalTotal > 0 || awaitingReceiptTotal > 0) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {pendingApprovalTotal > 0 && (
                <ActionTile
                  tone="purple" title={`${pendingApprovalTotal} awaiting your approval`}
                  byKind={pending!.pendingApproval.byKind}
                  onJump={k => { setKind(k); setTab('raise') }}
                />
              )}
              {awaitingReceiptTotal > 0 && (
                <ActionTile
                  tone="teal" title={`${awaitingReceiptTotal} ready to receive`}
                  byKind={pending!.awaitingReceipt.byKind}
                  onJump={k => { setKind(k); setTab('raise') }}
                />
              )}
            </div>
          )}

          {/* Material-type selector — drives the builder + list below. */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
            <div>
              <p className="text-sm font-medium text-gray-700">Material type</p>
              <p className="text-xs text-gray-400">Pick what you're buying — the builder and the orders below scope to it.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              {visibleKinds.map(k => {
                const meta = PO_KIND_META[k]
                const on = k === kind
                return (
                  <button key={k} onClick={() => setKind(k)}
                    className={`text-left rounded-lg border px-3 py-2 min-w-[8.5rem] flex-1 ${on ? 'border-blue-500 ring-1 ring-blue-500 bg-blue-50' : 'border-gray-200 bg-white hover:bg-gray-50'}`}>
                    <span className={`inline-block text-[11px] px-2 py-0.5 rounded-full ${KIND_CHIP[k]}`}>{meta.label}</span>
                    <span className="block text-[11px] text-gray-400 mt-1">{meta.blurb}</span>
                  </button>
                )
              })}
            </div>
            {/* Contextual links from the selected type's config (→ stock, ingest invoice). */}
            {config.links && config.links.length > 0 && (
              <div className="flex flex-wrap gap-3 pt-1">
                {config.links.map(l => (
                  <a key={l.href} href={l.href} className={`text-sm ${l.primary ? 'font-medium ' : ''}text-blue-600`}>{l.label}</a>
                ))}
              </div>
            )}
          </div>

          {/* Shared workbench for the selected type (embedded — no full-page chrome of its own). */}
          <PoWorkbench key={kind} embedded config={config} />
        </div>
      ) : (
        <PoHistoryTab />
      )}
    </div>
  )
}

function TabButton({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button onClick={onClick}
      className={`px-3.5 py-2.5 text-sm font-medium -mb-px border-b-2 ${on ? 'text-gray-900 border-blue-600' : 'text-gray-500 border-transparent hover:text-gray-700'}`}>
      {children}
    </button>
  )
}

function ActionTile({ tone, title, byKind, onJump }: {
  tone: 'purple' | 'teal'; title: string; byKind: Partial<Record<PoKind, number>>; onJump: (k: PoKind) => void
}) {
  const toneCls = tone === 'purple'
    ? 'bg-purple-50 border-purple-200' : 'bg-teal-50 border-teal-200'
  const titleCls = tone === 'purple' ? 'text-purple-800' : 'text-teal-800'
  const kinds = PO_KIND_ORDER.filter(k => (byKind[k] ?? 0) > 0)
  return (
    <div className={`rounded-xl border p-3 ${toneCls}`}>
      <p className={`text-sm font-semibold ${titleCls}`}>{title}</p>
      <div className="flex flex-wrap gap-1.5 mt-2">
        {kinds.map(k => (
          <button key={k} onClick={() => onJump(k)}
            className="text-[11px] bg-white/70 border border-white rounded-full px-2 py-0.5 text-gray-700 hover:bg-white">
            {PO_KIND_META[k].label} <span className="tabular-nums font-semibold">{byKind[k]}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
