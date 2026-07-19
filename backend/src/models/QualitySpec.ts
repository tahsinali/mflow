import mongoose from 'mongoose'

// One acceptance limit: "for THIS material/product, at THIS check, parameter X must be within
// min..max". The definition of "good" that MFlow previously had nowhere except PSD.
//
// `needsReview` mirrors the idiom already used for auto-created ProductConfig stubs: a row copied
// from another product arrives unreviewed and is NOT APPLIED until a human saves it — evaluateReading
// treats it as "no spec". That matters because these numbers end up on a certificate sent to a
// customer, and nothing should certify a batch against a limit no human approved.
const QualitySpecSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  stage: { type: String, enum: ['grain_inspection', 'intermediate_goods'], required: true },
  subjectType: { type: String, enum: ['raw_material', 'product'], required: true },
  // RawMaterial._id for grain checks; productKey (grainVariety) for flour checks.
  subjectRef: { type: String, required: true },
  parameter: { type: String, required: true },        // key from constants/qualityParameters.ts
  min: { type: Number },
  max: { type: Number },                              // at least one of min/max must be set
  active: { type: Boolean, default: true },           // soft-disable without losing history
  needsReview: { type: Boolean, default: false },     // copied default, not yet approved by a human
  copiedFrom: { type: String, default: '' },          // provenance: subjectRef this was copied from
  copiedFromLabel: { type: String, default: '' },     // display name, denormalised for the editor
  updatedBy: { type: String },
  updatedByName: { type: String },
}, { timestamps: true })

QualitySpecSchema.index({ orgId: 1, stage: 1, subjectRef: 1, parameter: 1 }, { unique: true })

export default mongoose.model('QualitySpec', QualitySpecSchema)
