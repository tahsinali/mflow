import mongoose from 'mongoose'

// The weekly rhythm: what happens every <weekday>. Fill from rhythm turns these into a week's plan.
//   kind 'work'    — a family's step, done by hand or on a machine, by named people, for fixed hours
//                    (hand: each person's hours; machine: machine hours the people tend it for)
//   kind 'routine' — a task with no product (stock count, cleaning, dispatch), printed on day sheets
// weekday 0 = Sunday … 6 = Saturday.
const RhythmSlotSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  weekday: { type: Number, required: true, min: 0, max: 6 },
  kind: { type: String, enum: ['work', 'routine'], required: true },
  familyId: { type: String, default: null },   // or 'all': pouch prep (stickering / batch-coding) for every family
  step: { type: String, enum: ['stickering', 'batch_coding', 'grinding', 'mixing', 'making', 'filling_casing', null], default: null },
  how: { type: String, enum: ['hand', 'ffs', 'small'], default: 'hand' },
  task: { type: String, default: null },
  assignees: { type: [String], default: [] },
  hours: { type: Number, required: true, min: 0.25, max: 24 },
  // Filling only: the pack sizes (grams) this slot runs, in running order (e.g. NOICE 400 g then 5 kg, to keep
  // changeovers down). Empty = any size, earliest due first.
  packSizes: { type: [Number], default: [] },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

RhythmSlotSchema.index({ orgId: 1, weekday: 1 })

export default mongoose.model('RhythmSlot', RhythmSlotSchema)
