import mongoose from 'mongoose'

// Per-client batch-code FORMAT selection (W4g). One row per (org, clientGstin). Governs which format
// the QM's Release Batch Code card auto-suggests. Default when a client has no row: 'millstory' (own
// brand — FirstClub, Blinkit Gourmet, DTC). 'noice' = Rainier Foods private-label.
const ClientBatchFormatSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true }, // stable client key (matches ClientSkuMapping.clientGstin)
  clientName: { type: String },                  // display brand, e.g. 'FirstClub'
  format: { type: String, enum: ['millstory', 'noice'], default: 'millstory' },
  createdBy: { type: String },
}, { timestamps: true })

ClientBatchFormatSchema.index({ orgId: 1, clientGstin: 1 }, { unique: true })

export default mongoose.model('ClientBatchFormat', ClientBatchFormatSchema)
