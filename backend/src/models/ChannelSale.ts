import mongoose from 'mongoose'

// One day's sell-through for one channel listing in one city — an EVENT, not a running total.
// FirstClub's "MTD Report" names its coverage window, not its numbers: a report sent on the 23rd and
// one sent on the 31st carry byte-identical rows for the days they share (verified against two real
// August files: 819 overlapping rows, zero value differences, zero rows unique to the older file).
//
// That is why the unique key below is the whole dedup story. Re-forwarding the same report, or a
// month's worth of overlapping reports in any order, upserts onto the same documents and converges on
// the same totals. There is no snapshot chain and no delta arithmetic anywhere in this feature.
//
// `gmv` is the CHANNEL'S RETAIL VALUE (what the shopper paid), NOT our revenue — FirstClub's 5kg
// Sharbati shows ₹645/unit here against our ₹339.70 NLC. Never present this as MillStory earnings.
const ChannelSaleSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  // Sales channel this report came from. One collection serves every channel that sends a periodic
  // sell-through export; `firstclub` is the only live feed today.
  channel: { type: String, required: true, default: 'firstclub' },
  saleDate: { type: Date, required: true },     // the calendar day sold (parsed from DD-MM-YYYY)
  // The channel's listing id (FirstClub calls it FCN). NOT our SKU and NOT their PO SKU — a third,
  // separate code space. Kept for traceability only; analytics groups by `productName`, because the
  // channel re-lists one physical product under new FCNs over time (Haldi 100g, Coriander 100g and
  // Whole Wheat 1kg each carry two FCNs with one name, so name-grouping merges the relist for free).
  channelSku: { type: String, required: true },
  productName: { type: String, required: true },  // the grouping key for all reporting
  brand: { type: String, default: '' },
  city: { type: String, required: true },         // 'BLR' | 'HYD' — channel's own market code
  units: { type: Number, required: true },
  gmv: { type: Number, required: true },          // ₹, channel retail value (see note above)
  // Provenance: which upload/email this row most recently arrived on. Overwritten on re-ingest, so it
  // always names the newest source that asserted this row.
  sourceLabel: { type: String, default: '' },
}, { timestamps: true })

// The dedup key. A channel reports at most one line per listing per city per day.
ChannelSaleSchema.index({ orgId: 1, channel: 1, saleDate: 1, channelSku: 1, city: 1 }, { unique: true })
// Reporting: date-range scans scoped to an org+channel.
ChannelSaleSchema.index({ orgId: 1, channel: 1, saleDate: 1 })

export default mongoose.model('ChannelSale', ChannelSaleSchema)
