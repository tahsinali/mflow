import mongoose from 'mongoose'

const EquipmentSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  machineNumber: Number,
  type: {
    type: String,
    enum: ['stone_mill', 'sieve', 'heat_sealer', 'filler', 'metal_detector'],
    required: true
  },
  stoneType: { type: String, enum: ['natural_granite', 'emery'], default: null },
  manufacturer: String,
  isActive: { type: Boolean, default: true },
}, { timestamps: true })

export default mongoose.model('Equipment', EquipmentSchema)
