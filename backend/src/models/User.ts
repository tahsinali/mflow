import mongoose from 'mongoose'

const UserSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  firebaseUid: { type: String, required: true, unique: true },
  email: { type: String, required: true },
  displayName: { type: String, required: true },
  roles: {
    type: [String],
    enum: ['plant_manager','ops_manager','quality_manager','supervisor',
           'inventory_manager','miller','siever','packer','dispatcher'],
    required: true,
    validate: { validator: (v: string[]) => Array.isArray(v) && v.length > 0, message: 'at least one role' },
  },
  // WS-6 21a: within-role specialization. Affinity only — boosts My Tasks ordering, never gates access.
  // Optional (a worker may have none). Enum mirrors services/skills.ts SKILLS.
  skills: {
    type: [String],
    enum: ['milling','sieving','batch_coding','filling','sealing','cartoning','cleaning'],
    default: [],
  },
  wageType: { type: String, enum: ['daily','hourly','monthly'] },
  wageRate: Number,
  isActive: { type: Boolean, default: true },
}, { timestamps: true })

export default mongoose.model('User', UserSchema)
