import mongoose from 'mongoose'

// A personal, persisted upkeep notification — the one thing today's live badge (a recomputed
// count) doesn't have: per-user acknowledge/dismiss state. Written once, at the moment an event
// fires (services/upkeepNotify.ts), to every uid it concerns. Three surfaces read the same rows:
// the bell menu (all mine, newest first), the "you have upkeep tasks" banner (unseen only), and
// the nav badge (unseen count) — one model, three renderings, not three features.
const NotificationSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  uid: { type: String, required: true },             // who this notification is FOR
  kind: { type: String, enum: ['sent_back', 'missed', 'nudge'], required: true },
  source: { type: String, enum: ['compliance', 'incident'], required: true },
  sourceId: { type: mongoose.Schema.Types.ObjectId, required: true },  // ComplianceLog or Incident _id
  message: { type: String, required: true },          // pre-rendered — the menu never has to join
  url: { type: String, default: '' },                 // deep link, e.g. /compliance/mine
  status: { type: String, enum: ['unseen', 'acknowledged', 'dismissed'], default: 'unseen' },
  createdBy: { type: String, default: 'system' },
}, { timestamps: true })

NotificationSchema.index({ orgId: 1, uid: 1, status: 1, createdAt: -1 })

export default mongoose.model('Notification', NotificationSchema)
