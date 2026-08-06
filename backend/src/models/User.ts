import mongoose from 'mongoose'

const UserSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  firebaseUid: { type: String, required: true, unique: true },
  email: { type: String, required: true },              // Firebase login identity (may be a shared/role inbox)
  // Where system notifications for this person actually go (escalations, digests). The login `email`
  // can be a shared alias like miller@… that nobody reads; notifyEmail is the real reachable address.
  // Optional — recipient resolution falls back to `email` when it's unset. See services/email.ts.
  notifyEmail: { type: String },
  displayName: { type: String, required: true },
  roles: {
    type: [String],
    enum: ['plant_manager','ops_manager','accountant','analyst','quality_manager','supervisor',
           'inventory_manager','miller','siever','packer','housekeeping','attendance_manager'],
    required: true,
    validate: { validator: (v: string[]) => Array.isArray(v) && v.length > 0, message: 'at least one role' },
  },
  // WS-6 21a/21b: within-role specialization (packer). Affinity ordering + hard gate for sealing/
  // cartoning. Optional (a worker may have none). Enum mirrors services/skills.ts SKILLS.
  skills: {
    type: [String],
    enum: ['batch_coding','stickering','manual_fill','machine_fill','sealing','cartoning'],
    default: [],
  },
  wageType: { type: String, enum: ['daily','hourly','monthly'] },
  wageRate: Number,
  // Employment window. Payroll materializes one attendance day per calendar date per worker, so
  // both ends are load-bearing:
  //   joinedOn — a mid-month joiner earns (monthlyWage / absenceDivisor) × payable days worked,
  //              and no date before they joined may ever be counted as an absence.
  //   leftOn   — without it a resigned worker keeps generating unresolved days in the supervisor's
  //              queue forever. Null means still employed.
  // Both are dates, not months: people join and leave mid-month. `isActive` is a login/visibility
  // flag and is NOT a substitute — it has no date, so it cannot tell payroll which days to count.
  joinedOn: { type: Date },
  leftOn: { type: Date },
  isActive: { type: Boolean, default: true },
}, { timestamps: true })

export default mongoose.model('User', UserSchema)
