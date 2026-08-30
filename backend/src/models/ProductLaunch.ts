import mongoose from 'mongoose'
import { LAUNCH_STAGES, LAUNCH_ITEM_STATUSES, LAUNCH_STATUSES } from '../constants/launchStages'

// One new-product launch, with its NPD checklist embedded. At the expected volume (a handful in
// flight, maybe a dozen a year) a separate item collection buys nothing.
//
// NOTE: there is deliberately NO `stage` field on the launch — see constants/launchStages.ts.
const LaunchItemSchema = new mongoose.Schema({
  key: { type: String, required: true },              // stable slug, unique within the launch
  stage: { type: String, enum: LAUNCH_STAGES, required: true },
  title: { type: String, required: true },
  status: { type: String, enum: LAUNCH_ITEM_STATUSES, default: 'open' },
  // THE OWNER PAIR IS LOAD-BEARING. Marketing and lab work belongs in this tracker, but the nine
  // seeded roles are all ops and there is no marketing role. `ownerUid` set means a real MFlow user;
  // `ownerName` alone means an external owner — 'Sigma Lab (ext)', 'Zara (ext)'. No new role, and no
  // login issued to anyone who does not otherwise need one.
  ownerUid: { type: String, default: '' },
  ownerName: { type: String, default: '' },
  dueDate: { type: Date },
  notes: { type: String, default: '' },               // costing lives here — no structured ₹ fields
  blockedReason: { type: String, default: '' },
  link: { type: String, default: '' },                // UNRESOLVED pattern; see services/productLaunch
  completedAt: { type: Date },
  completedBy: { type: String },
  // IST day-key ('2026-08-30') of the last due-date nudge sent for this item. Dedup only: the sweep
  // is idempotent within a day, so a re-run (or a second Scheduler delivery) can't mail twice.
  dueNotifiedOn: { type: String, default: '' },
}, { _id: false })

const ProductLaunchSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },             // 'Ragi Pancake Mix 250g'
  targetChannel: { type: String, default: '' },       // free text: 'FirstClub' | 'D2C' | 'Blinkit'
  // PRODUCT category — 'flour', 'mix', 'snack'. A launch-level grouping, so the page can be filtered
  // to one kind of product. Free text: the UI offers a dropdown built from the values already in use
  // plus "+ Add New Category", so no fixed list and no config collection to maintain.
  category: { type: String, default: '' },
  ownerUid: { type: String, default: '' },            // overall DRI (Firebase uid)
  ownerName: { type: String, default: '' },           // denormalised for display
  targetLaunchDate: { type: Date },
  status: { type: String, enum: LAUNCH_STATUSES, default: 'active' },
  statusNote: { type: String, default: '' },          // why parked / killed
  // DELIBERATELY NOT TIED TO MFLOW CONFIG. This is a planning tool for the months BEFORE a product
  // exists in the system — it holds no clientSku, no grainVariety, and no client FK, and it verifies
  // nothing against ProductConfig / MaterialBom / CartonConfig / QualitySpec. Creating the config
  // rows is a checkbox here and real work over there, later (Tahsin, 2026-08-30: "stay away from
  // trying to tie this to post-production… it will become a hairball"). Marking a launch live is a
  // plain status flip. Don't reintroduce the coupling.
  // Master/config-like data (like Vendor, PackingMaterial): defaults FALSE and "Purge test data"
  // never touches it. Not job-linked — must NOT be added to services/testData.ts.
  isTest: { type: Boolean, default: false },
  items: { type: [LaunchItemSchema], default: [] },
  createdBy: { type: String, required: true },
  updatedBy: { type: String },
}, { timestamps: true })

ProductLaunchSchema.index({ orgId: 1, status: 1 })

export default mongoose.model('ProductLaunch', ProductLaunchSchema)
