import mongoose from 'mongoose'

// Maps a client's PO line identity to internal production facts. Keyed on (client, clientSku) —
// the stable id — so messy descriptions resolve to one product/pack/mode and milling consolidates
// across clients. grainVariety is a FK into ProductConfig.productKey (null for non-milled items).
const ClientSkuMappingSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true }, // stable client key
  clientName: { type: String },                  // display brand: 'FirstClub' | 'NOICE'
  clientSku: { type: String, required: true },    // 'SKU252911252' | '783207'
  grainVariety: { type: String, default: null },  // FK ProductConfig.productKey; null = non-milled
  productLabel: { type: String, required: true }, // 'Sharbati 1kg Pouch'
  shortLabel: { type: String },                   // floor-facing short label for task cards, e.g. 'Sharb 1kg'
  packSizeGrams: { type: Number },
  packForm: { type: String, enum: ['pouch', 'jar', 'carton'], default: 'pouch' },
  productionMode: { type: String, enum: ['in_house', 'outsourced', 'repack'], default: 'in_house' },
  status: { type: String, enum: ['pending', 'confirmed'], default: 'pending' }, // pending = LLM-proposed
  confirmedBy: { type: String },
  confirmedAt: { type: Date },
}, { timestamps: true })

ClientSkuMappingSchema.index({ orgId: 1, clientGstin: 1, clientSku: 1 }, { unique: true })

export default mongoose.model('ClientSkuMapping', ClientSkuMappingSchema)
