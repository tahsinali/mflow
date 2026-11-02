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
           'inventory_manager','miller','siever','packer','housekeeping','hr','npd_manager','auditor'],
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
  // Employee master (attendance-wages phase 2). Contact + bank for the person, not their login.
  // Editable only from the Employees page (routes/users.ts PATCH /:id/profile), plant-manager gated.
  phone: { type: String },
  address: { type: String },
  // Bank details for payouts. `select: false` per field — precedent is `pinHash` below — so bank
  // details never ship in the list endpoint (GET /) or any query that doesn't explicitly ask for
  // them via `.select('+bank.accountNumber +bank.ifsc +bank.holderName')`.
  bank: {
    accountNumber: { type: String, select: false },
    ifsc: { type: String, select: false },
    holderName: { type: String, select: false },
  },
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
  // Floor "login code + PIN" path (alternative to email+password). The 4-digit `loginCode` is the
  // identity a worker types on the login screen's Code tab; because that screen has no org context,
  // the code must be UNIQUE ACROSS THE WHOLE COLLECTION (live + demo orgs share one pool of 1000–9999,
  // plenty for a handful of users) so `findOne({ loginCode })` is unambiguous. `sparse` so the many
  // pre-existing users without a code don't collide on null. `pinHash` is a salted scrypt hash
  // (services/pinHash.ts) — the PIN itself never lands here, and never touches Firebase Auth. A user
  // with a code but no pinHash simply can't log in by code yet (admin/worker sets the PIN first).
  loginCode: { type: String, unique: true, sparse: true },
  pinHash: { type: String, select: false },       // never shipped to the client
  // Online brute-force throttle for code-login (a 4-digit code + short PIN is guessable). After
  // PIN_MAX_ATTEMPTS consecutive misses the code path locks until `pinLockedUntil`; a success clears both.
  pinFailedAttempts: { type: Number, default: 0 },
  pinLockedUntil: { type: Date },
}, { timestamps: true })

export default mongoose.model('User', UserSchema)
