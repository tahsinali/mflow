import mongoose from 'mongoose'

const HopperLoadSchema = new mongoose.Schema({
  // The miller now enters kg directly; sacks/kgPerSack are legacy (kept for old runs that stored them).
  sacks: { type: Number },
  kgPerSack: { type: Number },
  kg: { type: Number, required: true },
  at: { type: Date, default: Date.now },
}, { _id: false })

const InRunCheckSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  temperature: { type: Number, required: true },
  fineness: { type: String, enum: ['normal', 'fine', 'coarse'], required: true },
  remedied: { type: Boolean, default: false },
  action: { type: String, enum: ['corrected', 'cooled', null], default: null },
  notes: { type: String, default: '' },
}, { _id: false })

const MillRunSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment', required: true },
  millNumber: { type: Number, required: true },
  status: {
    type: String,
    enum: ['pre_clean', 'setup', 'trial', 'running', 'cooling', 'stopped', 'post_clean', 'done'],
    default: 'pre_clean',
  },
  preClean: { items: [String], grainVerified: Boolean, at: Date },
  setup: { coarseness: { type: String, enum: ['fine', 'medium_fine', 'medium', 'coarse'] }, rpm: Number, at: Date },
  trial: { handFeel: { type: String, enum: ['normal', 'fine', 'coarse'] }, notes: String, at: Date },
  hopperLoads: { type: [HopperLoadSchema], default: [] },
  inRunChecks: { type: [InRunCheckSchema], default: [] },
  postClean: { cleaned: Boolean, items: [String], note: String, at: Date },
  createdBy: { type: String, required: true },
}, { timestamps: true })

MillRunSchema.index({ orgId: 1, jobId: 1, status: 1 })
MillRunSchema.index({ orgId: 1, equipmentId: 1, status: 1 })

export default mongoose.model('MillRun', MillRunSchema)
