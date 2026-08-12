import mongoose from 'mongoose'

// Per-asset fixed-asset register — the source of straight-line depreciation for the P&L (services/pnl.ts)
// and the reconciliation bridge. Reference/config data: isTest defaults false; "Purge test data" never
// touches it (services/testData.ts only clears test jobs + children), same as MisOverride/Vendor.
const FixedAssetSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  cost: { type: Number, required: true },              // acquisition ₹ (ex-GST)
  purchaseDate: { type: Date, required: true },        // drives depreciation start month (IST)
  usefulLifeYears: { type: Number, required: true },
  salvageValue: { type: Number, default: 0 },
  disposedDate: { type: Date, default: null },
  disposalProceeds: { type: Number, default: null },   // reserved for a future asset-sale → Investing inflow
  notes: { type: String, default: '' },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

export default mongoose.model('FixedAsset', FixedAssetSchema)
