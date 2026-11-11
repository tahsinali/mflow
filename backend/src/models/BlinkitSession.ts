import mongoose from 'mongoose'

// The org's logged-in session on Blinkit's partner portal (partnersbiz.com), plus the bookkeeping the
// daily pulse needs. One document per org.
//
// The portal issues an opaque access token (24h) and refresh token (7 days); rotating returns a NEW
// pair, so a run every day keeps the session alive indefinitely. Only when the job misses about a
// week does it fall back to an email OTP — which reaches us through a Gmail forward
// (services/inboundBlinkitOtp.ts) and lands in `pendingOtp` for the waiting run to use.
//
// Tokens are stored ENCRYPTED (services/secretBox.ts): they grant access to the portal, and a database
// dump must not hand that over. They are never sent to the client, and never logged.
const BlinkitSessionSchema = new mongoose.Schema({
  orgId: { type: String, required: true, unique: true },
  accessTokenEnc: { type: String, default: null },
  refreshTokenEnc: { type: String, default: null },
  accessExpiresAt: { type: Date, default: null },
  refreshExpiresAt: { type: Date, default: null },   // estimate (rotation + 7 days); the portal decides
  lastLoginAt: { type: Date, default: null },        // last OTP login, as opposed to a rotation
  // Which portal entity the reports are for — read from the portal at login, not configured by hand.
  entityId: { type: String, default: null },
  entityType: { type: String, default: null },
  vendorId: { type: String, default: null },

  // OTP hand-off: the run stamps `otpRequestedAt`, the inbound mail stage fills `pendingOtp`, and the run
  // only accepts a code that arrived AFTER its own request — an old code can never be replayed.
  otpRequestedAt: { type: Date, default: null },
  pendingOtp: {
    code: { type: String, default: null },
    receivedAt: { type: Date, default: null },
  },

  // A run takes a lock so a manual run and the cron can't rotate the tokens out from under each other.
  runningSince: { type: Date, default: null },
  lastPulseDay: { type: String, default: null },     // IST YYYY-MM-DD the pulse was last emailed
  lastRun: {
    at: { type: Date, default: null },
    status: { type: String, default: null },         // 'sent' | 'failed' | 'skipped'
    reason: { type: String, default: null },
    reportId: { type: String, default: null },
    salesFrom: { type: String, default: null },
    salesTo: { type: String, default: null },
    inserted: { type: Number, default: 0 },
    unchanged: { type: Number, default: 0 },
    updated: { type: Number, default: 0 },
    stockRows: { type: Number, default: 0 },
    loggedIn: { type: Boolean, default: false },     // true when this run needed an OTP login
  },
}, { timestamps: true })

export default mongoose.model('BlinkitSession', BlinkitSessionSchema)
