import mongoose from 'mongoose'

const ProductionJobSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  product: { type: String, required: true },
  productCategory: { type: String, enum: ['flour', 'spice', 'mix'], required: true },
  qty: { type: Number, required: true },
  unit: { type: String, default: 'kg' },
  status: {
    type: String,
    enum: ['pending', 'in_progress', 'qc_hold', 'completed', 'dispatched', 'cancelled', 'expired', 'superseded'],
    default: 'pending'
  },
  statusBeforeExpiry: { type: String },   // set on PO expiry, cleared on reopen
  shortId: { type: String, index: true },  // floor-facing stable id, e.g. "SH-7"; assigned at creation
  priority: { type: String, enum: ['urgent', 'normal', 'low'], default: 'normal' },
  rushClamped: { type: Boolean, default: false }, // true if any stage's due date clamped to today
  outsourced: { type: Boolean, default: false },  // back-compat mirror of productionMode === 'outsourced'
  productionMode: { type: String, enum: ['in_house', 'outsourced', 'repack'], default: 'in_house' },
  millingOnly: { type: Boolean, default: false },   // make-to-stock milling job (no packing); set by demand provisioning
  // The composite (blend) job this milling-only job was provisioned for. Set for kind:'grain' components
  // so re-provisioning the same composite is idempotent while distinct composites each get their own
  // grain milling job (consolidated by variety on the run card).
  provisionedFor: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  deliveryDeadline: { type: Date, required: true },
  plannedDate: Date,
  plannedEquipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' },
  batchCode: String,
  mfgDate: Date,   // legacy; no longer captured at release (WS-3 dropped the mfg-date field)
  // WS-3 (#6): QM enters packing date + shelf life (days); expiry is DERIVED (packingDate +
  // shelfLifeDays), never entered directly. expiryDate is the computed value persisted for label/display.
  packingDate: Date,
  shelfLifeDays: Number,
  expiryDate: Date,
  mrp: Number,            // ₹ printed on the pack alongside the batch code; entered by QM at release

  batchCodeReleasedBy: String,
  batchCodeReleasedAt: Date,
  batchCodeApproved: { type: Boolean, default: false },
  batchCodePhotoUrl: String,
  clientName: String,
  poNumber: String,             // the run's primary PO (first uploaded); see sourceAllocations for all member POs
  clientSku: String,
  clientGstin: String,          // from the PO header — enables single-client challan filtering (M6)
  // How this (possibly aggregated) job's ordered units split back across the run's member POs. One
  // entry for a single-warehouse run; ≥2 when several POs were merged (NOICE's two warehouses). Drives
  // the dispatch split (one lot → per-warehouse challan) and GRN PO-matching.
  sourceAllocations: { type: [{ poNumber: String, clientGstin: String, units: Number, _id: false }], default: undefined },
  unitSellPrice: { type: Number },  // from the PO line; null for PO-less manual jobs (M6 invoice)
  hsn: { type: String },
  gstRate: { type: Number },        // percent
  coo: { type: String, default: 'India' },
  grainVariety: String,
  // M5 Slice 4b — repack/outsourced flow-through: the cost-bearing RawMaterial lot auto-created at
  // inventory_receive_goods, consumed whole at the trigger task (fill for repack, dispatch for outsourced).
  receivedLotId: String,
  materialLots: [{
    materialLotId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialLot' },
    qtyUsedKg: Number,
  }],
  milledTotalKg: Number,
  // Packing — unit-based (pouches/jars), not kg. Target from PO (seeded for now).
  packSizeGrams: Number,        // grams per unit (e.g. 500)
  targetUnits: Number,          // unit count to produce
  packForm: { type: String, enum: ['pouch', 'jar'], default: 'pouch' },
  // Finished-goods rollups, written on Box & Carton completion.
  packedUnits: Number,
  cartonCount: Number,
  packedTotalKg: Number,
  // #15: production shortfall — set at Box & Carton when packedUnits < targetUnits. The remainder can
  // be produced via a backorder CHILD job (we never reopen this completed job). parentJobId links a
  // remainder child back to its origin; remainderJobId on the origin guards against double-spawn.
  shortfallUnits: Number,
  parentJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  remainderJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  // Eager makeup: a job now spawns a makeup child the moment ANY production stage records short —
  // not just at dispatch. `makeupSpawnedUnits` is the running total of units already sent to makeup
  // children, so each later short stage spawns only its NEW increment (see services/makeup.ts).
  // `remainderJobId` holds the FIRST child (back-compat for owesMakeup checks); the full lineage is
  // in `makeupChildJobIds`.
  makeupSpawnedUnits: { type: Number, default: 0 },
  makeupChildJobIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' }],
  createdBy: { type: String, required: true },
  holdReason: String,
  heldByTask: { type: mongoose.Schema.Types.ObjectId, ref: 'Task' },
  heldAt: Date,
  closedReason: String,
  closedBy: String,
  closedAt: Date,
  // M6 dispatch: a job reaches 'dispatched' only via a dispatched Challan.
  dispatchState: { type: String, enum: ['not_dispatched', 'partially_dispatched', 'dispatched'], default: 'not_dispatched' },
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan' },
}, { timestamps: true })

export default mongoose.model('ProductionJob', ProductionJobSchema)
