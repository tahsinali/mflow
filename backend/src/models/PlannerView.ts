import mongoose from 'mongoose'

// Per-user "what the order book looked like when I last acknowledged it", for the Needs Attention
// "Order changes since last plan" group. `seen` is a snapshot, not just a timestamp: nothing else in
// the app records that a Sales Order's dispatch date moved, so a diff needs the old value.
// key = `${PoDraft._id}|${ourSku}`; units = ordered units of that product on that SO.
const SeenSchema = new mongoose.Schema({
  key: { type: String, required: true },
  units: { type: Number, required: true },
  target: { type: String, default: null },
}, { _id: false })

const PlannerViewSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  userId: { type: String, required: true },
  lastOpenedAt: { type: Date, default: Date.now },
  seen: { type: [SeenSchema], default: [] },
}, { timestamps: true })

PlannerViewSchema.index({ orgId: 1, userId: 1 }, { unique: true })

export default mongoose.model('PlannerView', PlannerViewSchema)
