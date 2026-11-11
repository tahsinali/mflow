import mongoose from 'mongoose'

// Blinkit's "Stock on Hand" for our items, one row per warehouse per item per snapshot day. The portal
// refreshes it once a day (about 7am); `snapshotDate` is the portal's own date for the snapshot, so
// pulling it twice in a day upserts onto the same rows.
//
// backendQty = stock in Blinkit's warehouse (the "feeder" / backend facility);
// frontendQty = stock already pushed to the dark stores that serve shoppers. Something can sit in the
// warehouse with nothing on the shelves, so the pulse reads the two separately.
const BlinkitStockSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  snapshotDate: { type: Date, required: true },     // UTC midnight of the portal's created_at day
  facilityId: { type: String, required: true },
  facilityName: { type: String, required: true },
  itemId: { type: String, required: true },         // Blinkit item id — same code space as the sales CSV
  itemName: { type: String, required: true },
  backendQty: { type: Number, required: true },
  frontendQty: { type: Number, required: true },
}, { timestamps: true })

BlinkitStockSchema.index({ orgId: 1, snapshotDate: 1, facilityId: 1, itemId: 1 }, { unique: true })

export default mongoose.model('BlinkitStock', BlinkitStockSchema)
