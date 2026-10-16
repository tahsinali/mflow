import mongoose from 'mongoose'

// Maps a client's PO line identity to internal production facts. Keyed on (client, clientSku) —
// the stable id — so messy descriptions resolve to one product/pack/mode and milling consolidates
// across clients. grainVariety is a FK into ProductConfig.productKey (null for non-milled items).
const ClientSkuMappingSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true }, // stable client key
  clientName: { type: String },                  // display brand: 'FirstClub' | 'NOICE'
  clientSku: { type: String, required: true },    // 'SKU252911252' | '783207'
  // Our own internal SKU/product code. An alias, NOT a refactor: clientSku stays the operational key
  // on jobs/lots/dispatch. Many client SKUs that are the same physical product share one ourSku, so
  // reporting can group own-branded goods sold through multiple channels. null = not yet grouped.
  ourSku: { type: String, default: null },
  grainVariety: { type: String, default: null },  // FK ProductConfig.productKey; null = non-milled
  productLabel: { type: String, required: true }, // 'Sharbati 1kg Pouch'
  shortLabel: { type: String },                   // floor-facing short label for task cards, e.g. 'Sharb 1kg'
  packSizeGrams: { type: Number },
  packForm: { type: String, enum: ['pouch', 'jar', 'carton'], default: 'pouch' },
  // Packed from film rolls on the FFS (fully automatic). The Task Planner plans it as its own row
  // ('<ourSku>~roll'), with no stickering / batch-coding. All NOICE products; some FirstClub flours later.
  onRolls: { type: Boolean, default: false },
  productionMode: { type: String, enum: ['in_house', 'outsourced', 'repack'], default: 'in_house' },
  // Per-SKU price master (₹/unit). Source of truth for value reporting; reports fall back to the
  // job/lot snapshot (unitSellPrice/mrp) when a price is blank here. nlc = Net Landing Cost to the
  // channel (net billing price after trade discounts) — a price point, not a production cost.
  nlc: { type: Number, default: null },
  mrp: { type: Number, default: null },
  sellingPrice: { type: Number, default: null },
  gstRate: { type: Number, default: 5 }, // % GST; prices above are GST-exclusive (tax added on top)
  // NOICE 2-digit per-SKU batch-code (e.g. '01' = Sharbati 400g). Only used when the client's batch
  // format is 'noice'; the growing approved-code table is configured here per SKU, not hardcoded.
  noiceSkuCode: { type: String, default: null },
  // Price-review trail. A client's PO quoting a different price raises a discrepancy that someone has
  // to settle (services/priceDiscrepancies); these record that it was looked at and which way it went.
  priceReviewedBy: { type: String, default: null },
  priceReviewedAt: { type: Date, default: null },
  priceReviewKeptMaster: { type: Boolean, default: false },
  status: { type: String, enum: ['pending', 'confirmed'], default: 'pending' }, // pending = LLM-proposed
  confirmedBy: { type: String },
  confirmedAt: { type: Date },
}, { timestamps: true })

ClientSkuMappingSchema.index({ orgId: 1, clientGstin: 1, clientSku: 1 }, { unique: true })

export default mongoose.model('ClientSkuMapping', ClientSkuMappingSchema)
