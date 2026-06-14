import mongoose from 'mongoose'

const SubLotSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  index: { type: Number, required: true },
  drumCount: { type: Number, required: true },
  quality: { type: String, enum: ['normal', 'coarse', 'fine'], required: true },
  notes: { type: String, default: '' },
  status: { type: String, enum: ['pending', 'released', 'held'], default: 'pending' },
  createdBy: { type: String, required: true },
}, { timestamps: true })

SubLotSchema.index({ orgId: 1, jobId: 1, index: 1 })

export default mongoose.model('SubLot', SubLotSchema)
