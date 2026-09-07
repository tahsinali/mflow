import mongoose from 'mongoose'

// Cache for the AI narrative on the Channel Sales page. One document per (org, channel, scope) —
// scope being the window + city filter the insight describes, so switching filters doesn't show a
// summary written about different numbers.
//
// `factSignature` is a hash of the FACTS the text was written from. When the underlying numbers move
// (a new report is ingested), the signature drifts and the page marks the insight stale rather than
// silently presenting prose about last week's data as if it were current.
const ChannelSalesInsightSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  channel: { type: String, required: true, default: 'firstclub' },
  scopeKey: { type: String, required: true },      // 'from|to|city'
  factSignature: { type: String, required: true },
  text: { type: String, default: '' },
  generatedAt: { type: Date },
  /** false when the text is the deterministic fallback (no API key, or the model call failed). */
  fromModel: { type: Boolean, default: false },
}, { timestamps: true })

ChannelSalesInsightSchema.index({ orgId: 1, channel: 1, scopeKey: 1 }, { unique: true })

export default mongoose.model('ChannelSalesInsight', ChannelSalesInsightSchema)
