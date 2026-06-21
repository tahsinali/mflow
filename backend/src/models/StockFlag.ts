import mongoose from 'mongoose'

// Raised when a packer declares a variety out-of-stock while the ledger still shows kg on hand
// (the "supervisor finds two drums" cross-check). A supervisor verifies and resolves.
const StockFlagSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  grainVariety: { type: String, required: true },
  declaredBy: { type: String, required: true },
  declaredByName: { type: String },
  systemOnHandKg: { type: Number, required: true }, // what the ledger showed at declare time
  status: { type: String, enum: ['open', 'resolved'], default: 'open' },
  resolvedBy: { type: String },
  resolvedAt: { type: Date },
  isTest: { type: Boolean, default: false }, // pilot-mode rows; swept by admin purge
}, { timestamps: true })

StockFlagSchema.index({ orgId: 1, status: 1 })

export default mongoose.model('StockFlag', StockFlagSchema)
