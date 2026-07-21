import mongoose from 'mongoose'

// An independent laboratory report. Deliberately holds NO verdict, remarks, or extracted readings:
// external labs measure different things from our in-house checks, so restating their findings in our
// own words would editorialise them. The document is published as-is and the reader draws their own
// conclusions.
//
// Two different linkages, and they are not the same thing:
//   grainLotId       — internal bookkeeping: which lot was actually sampled and sent to the lab.
//   appliesToProducts — coverage: which finished goods this report vouches for, for VALIDITY_MONTHS
//                       from testedAt. A batch of a listed product made inside that window is covered
//                       EVEN IF it was milled from a different lot. That is intentional: this is
//                       periodic product-level assurance, not per-lot certification.
const ExternalLabTestSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  lab: { type: String, required: true },                 // laboratory name
  certificateNo: { type: String, default: '' },
  testedAt: { type: Date, required: true },
  validUntil: { type: Date, required: true },            // testedAt + VALIDITY_MONTHS, stored for querying
  grainLotId: { type: String, default: '' },             // GrainLot.lotId that was sampled
  appliesToProducts: { type: [String], default: [] },    // productKeys (grainVariety) this covers
  // One report can carry SEVERAL documents (e.g. a certificate plus its annexes / multiple pages
  // scanned separately). `files` is the canonical list; `fileUrl`/`fileName` mirror files[0] so older
  // rows and any reader that still asks for the single form keep working.
  files: {
    type: [{ url: { type: String, required: true }, name: { type: String, default: '' } }],
    default: [],
  },
  fileUrl: { type: String, required: true },             // Firebase Storage download URL — mirrors files[0]
  fileName: { type: String, default: '' },
  uploadedBy: { type: String },
  uploadedByName: { type: String },
}, { timestamps: true })

ExternalLabTestSchema.index({ orgId: 1, appliesToProducts: 1, testedAt: -1 })

export default mongoose.model('ExternalLabTest', ExternalLabTestSchema)
