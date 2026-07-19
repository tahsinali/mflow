import mongoose from 'mongoose'

// Customer-facing wording for a quality parameter, when the org wants something other than the draft
// in constants/qualityParameters.ts. Per-parameter, not per-product — the meaning of "ash" does not
// change between flours — which is why it does not live on QualitySpec.
//
// This copy is what a customer reads on a certificate or hears from Mili, so it is written by a human
// who knows the audience. Keep to describing what is MEASURED: a claim about what a parameter does
// for the eater is a health claim, and health claims are regulated.
const QualityParameterWordingSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  parameter: { type: String, required: true },   // key from constants/qualityParameters.ts
  publicLabel: { type: String, required: true },
  plainMeaning: { type: String, required: true },
  updatedBy: { type: String },
  updatedByName: { type: String },
}, { timestamps: true })

QualityParameterWordingSchema.index({ orgId: 1, parameter: 1 }, { unique: true })

export default mongoose.model('QualityParameterWording', QualityParameterWordingSchema)
