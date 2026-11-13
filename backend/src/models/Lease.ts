import mongoose, { Schema } from 'mongoose'

// A short-lived, cross-instance mutex: one document per key. Cloud Run can run several instances, so
// an in-process lock is not enough. `expiresAt` caps how long a crashed holder can block others; the
// TTL index only tidies up afterwards (it runs about once a minute, so acquire also clears expired
// rows itself).
const LeaseSchema = new Schema({
  _id: { type: String, required: true },
  token: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { versionKey: false })
LeaseSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export default mongoose.model('Lease', LeaseSchema)
