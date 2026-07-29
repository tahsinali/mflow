import mongoose from 'mongoose'

// One incremental contribution to a poolable packing task (batchcode/fill/seal/carton).
// Several workers add entries toward one shared target; each entry is name-attributed
// (per-entry name pick on the shared station tablet — see orchestration design §5).
const PackTallySchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  taskType: { type: String, required: true },
  count: { type: Number, required: true },     // units logged this entry
  cartons: Number,                             // carton step only
  unitsPerCarton: Number,                      // carton step only
  loggedByName: String,                        // per-entry name pick (attribution)
  addedBy: { type: String, required: true },   // auth uid (tablet session)
  // Bought-in fallback: set when this fill/pack tally was explicitly confirmed to draw same-variety
  // bought-in (intermediate-goods) flour because milled flour was short. Persists the operator's
  // confirmation from the tally gate through to the completion draw (taskEngine), which then draws
  // milled-first and the remainder from bought-in lots. Also the audit trail for the provenance switch.
  usedBoughtIn: { type: Boolean, default: false },
  usedBoughtInBy: String,                       // uid who confirmed the switch (audit)
  materialsUsed: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true },
    qtyPerUnit: { type: Number, required: true },
  }],
}, { timestamps: true })

export default mongoose.model('PackTally', PackTallySchema)
