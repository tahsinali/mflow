import mongoose from 'mongoose'

// One row per catalog code (ClientSkuMapping.ourSku) the Task Planner has seen. Created lazily the
// first time a code shows up with open demand (services/plannerDemand.ensurePlannerProducts). Holds the
// display name (the naming table lives in a one-off script, so it is stored, not derived) and the
// remembered "Also needs" ticks, so next week starts with the same optional steps.
const PlannerProductSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  ourSku: { type: String, required: true },
  displayName: { type: String, required: true },
  packSizeGrams: { type: Number, default: null },
  optionalSteps: { type: [{ type: String, enum: ['grinding', 'mixing', 'making', 'batch_coding', 'stickering'] }], default: [] },
  // The family it is planned in (PlannerFamily _id). In a family, its steps come from the family, not optionalSteps.
  familyId: { type: String, default: null },
  // '<ourSku>~roll' rows: the same catalog product packed from rolls on the FFS (no stickering / batch-coding).
  onRolls: { type: Boolean, default: false },
}, { timestamps: true })

PlannerProductSchema.index({ orgId: 1, ourSku: 1 }, { unique: true })

export default mongoose.model('PlannerProduct', PlannerProductSchema)
