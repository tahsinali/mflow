import mongoose from 'mongoose'

// The uniform shape every MFlow signal emits (rush-PO, new-SKU, needs-config, untrusted-date,
// quality-approval, low-stock, declared-empty, …). Bus-ready: a future notification layer just
// subscribes to these. SP-A produces them; routing/PA/push is a separate later project.
const SystemFlagSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, required: true },        // 'rush_po' | 'new_sku' | 'low_stock' | …
  severity: { type: String, enum: ['info', 'warning', 'critical'], default: 'info' },
  audience: { type: [String], default: ['common'] }, // roles that should see/hear it, or 'common'
  message: { type: String, required: true },     // human + PA ready
  source: { type: String, required: true },      // 'po_ingestion' | 'stock' | 'scheduling' | …
  payload: { type: mongoose.Schema.Types.Mixed, default: {} }, // refs: { jobId?, poId?, … }
  status: { type: String, enum: ['open', 'acknowledged', 'resolved'], default: 'open' },
  createdBy: { type: String },
  acknowledgedBy: { type: String },
  acknowledgedAt: { type: Date },
  resolvedBy: { type: String },
  resolvedAt: { type: Date },
}, { timestamps: true })

SystemFlagSchema.index({ orgId: 1, status: 1, type: 1 })

export default mongoose.model('SystemFlag', SystemFlagSchema)
