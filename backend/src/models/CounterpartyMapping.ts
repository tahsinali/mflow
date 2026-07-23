import { Schema, model } from 'mongoose'

// Remembered counterparty → category, so next month's upload lands pre-tagged. Reference data (never purged).
const CounterpartyMappingSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  counterpartyKey: { type: String, required: true },           // normalized: lowercased, trimmed
  direction: { type: String, enum: ['in', 'out'], required: true },
  categoryKey: { type: String, required: true }, categoryLabel: { type: String, default: '' },
  updatedBy: { type: String, default: '' },
}, { timestamps: true })

CounterpartyMappingSchema.index({ orgId: 1, counterpartyKey: 1, direction: 1 }, { unique: true })
export default model('CounterpartyMapping', CounterpartyMappingSchema)
