import mongoose from 'mongoose'

// Ad-hoc to-do items for the oversight layer (see spec 2026-07-25). Org-scoped, NOT tied to a
// production job, so the test-data purge never touches it — deliberately NO isTest field.
const TodoSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  scope: { type: String, enum: ['personal', 'shared'], required: true },
  title: { type: String, required: true, trim: true },
  notes: { type: String, default: '' },
  status: { type: String, enum: ['not_started', 'in_progress', 'completed'], default: 'not_started' },
  priority: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
  dueDate: { type: Date },
  assignedTo: { type: String },   // Firebase uid; shared items only; validated against TODO_ROLES users
  completedAt: { type: Date },
  completedBy: { type: String },
  createdBy: { type: String, required: true },
}, { timestamps: true })

TodoSchema.index({ orgId: 1, scope: 1, status: 1 })
TodoSchema.index({ orgId: 1, assignedTo: 1, status: 1 })

export default mongoose.model('Todo', TodoSchema)
