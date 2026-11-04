import mongoose from 'mongoose'
import { CLOSE_REASON_CODES } from '../services/closeReasons'

// Immutable per-PO close-out snapshot. Written once (upserted) when a PO closes — all_dispatched or
// expired. Frozen historical facts; never recomputed. Money is GST-inclusive. reconGap is null until the
// PO's GRN reconciles (the one allowed post-close fill-in).
const PoCloseoutSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  poNumber: { type: String, required: true },
  clientGstin: { type: String, required: true },
  clientName: String,
  closeReason: { type: String, enum: ['all_dispatched', 'expired'], required: true },
  // Human-entered explanation, captured only on a MANUAL close (Dispatch History's "Close" button) —
  // null for the automatic paths (fully dispatched, expiry sweep, GRN-recognition seal).
  closeNote: { type: String, default: null },
  // The fixed reason behind closeNote (services/closeReasons) — null for a legacy note no reason matches.
  reasonCode: { type: String, enum: [...CLOSE_REASON_CODES, null], default: null },
  closedAt: { type: Date, required: true },
  closedBy: { type: String, default: null },                       // firebase uid, or 'system' for an automatic close
  runPoLabel: String,                                              // the consolidated "A + B" it came from
  sourceRunDraftId: { type: mongoose.Schema.Types.ObjectId, ref: 'PoDraft' },
  orderedUnits: { type: Number, default: 0 },
  orderedValue: { type: Number, default: 0 },
  dispatchedUnits: { type: Number, default: 0 },
  dispatchedValue: { type: Number, default: 0 },
  receivedValue: { type: Number, default: null },
  dispatchGap: { type: Number, default: 0 },
  reconGap: { type: Number, default: null },                       // null until GRN reconciled
  mlotTotal: { type: Number, default: 0 },
  challanIds: { type: [mongoose.Schema.Types.ObjectId], ref: 'Challan', default: [] },
}, { timestamps: true })

PoCloseoutSchema.index({ orgId: 1, poNumber: 1, clientGstin: 1 }, { unique: true })

export default mongoose.model('PoCloseout', PoCloseoutSchema)
