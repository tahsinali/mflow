import mongoose from 'mongoose'

const OrgSchema = new mongoose.Schema({
  name: { type: String, required: true },
  slug: { type: String, required: true, unique: true },
  type: { type: String, enum: ['platform_admin', 'standard'], default: 'standard' },
  branding: {
    appName: { type: String, default: 'MFlow' },
    logoUrl: String,
    primaryColor: { type: String, default: '#2563eb' },
  },
  // Legal company identity used on generated documents (procurement PO letterhead).
  // Plant-manager-editable via the Company Profile page; the buyer-side details on POs.
  company: {
    legalName: String,                 // e.g. 'Rainier Foods & Health Pvt Ltd'
    gstin: String,
    pan: String,
    billingAddress: String,            // multi-line
    shippingAddress: String,           // multi-line
    shippingSameAsBilling: { type: Boolean, default: true },
    contactPhone: String,
    contactEmail: String,
    website: String,
    cin: String,                       // Companies Act registration number — printed on tax invoices
    // Our own state/city, printed on the invoice header. Not parsed out of billingAddress: that is a
    // free-text block people format however they like, and a tax invoice naming the wrong state is a
    // filing problem, so these are entered deliberately.
    stateName: String,
    cityName: String,
    logo: { data: String, contentType: String },   // base64 + mime; embedded in PO PDF
  },
  productCategories: [{ type: String, enum: ['flour', 'spice', 'mix'] }],
  subscriptionTier: { type: String, enum: ['starter', 'growth', 'enterprise'], default: 'starter' },
  settings: {
    timezone: { type: String, default: 'Asia/Kolkata' },
    currency: { type: String, default: 'INR' },
    // pilot mode tags newly-created jobs/claims/expenses as test data (isTest). Unset → treated as live.
    mode: { type: String, enum: ['pilot', 'live'], default: 'live' },
    drumVolumeLitres: Number,
    weeklyMaintenanceDay: String,
    millCheckIntervalMinutes: { type: Number, default: 45 },
    leadTimeOffsetDays: {
      milling:  { type: Number, default: 2 },
      sieving:  { type: Number, default: 2 },
      packing:  { type: Number, default: 1 },
      dispatch: { type: Number, default: 0 },
      inbound:  { type: Number, default: 2 },  // outsourced receive/inspect lead time
    },
    weeklyOffDays: { type: [Number], default: [0] }, // JS getDay(): 0=Sun … 6=Sat
    // The mill's holiday calendar — NAMED days, entered by HR (routes/holidays.ts).
    //
    // This is not cosmetic data. A holiday is subtracted from every worker's working days for the
    // month (services/attendanceCalendar.ts workingDaysForWorker), which is the denominator of their
    // day rate — so it prices their absence deduction, their overtime hour, and a daily wager's
    // whole payslip. It also auto-marks the day `holiday` on the attendance grid. Adding one
    // reprices an OPEN month for everybody, which is correct; doing it to a CLOSED month would make
    // the calendar disagree with the frozen PayrollMonth lines, so the route refuses that.
    //
    // Replaces the bare `holidays: [String]` below, which carried dates with no names and was
    // editable only by plant_manager in System Admin. See migrate-holiday-calendar.ts.
    holidayCalendar: {
      type: [{
        _id: false,
        date: { type: String, required: true },   // ISO 'yyyy-mm-dd'
        label: { type: String, default: '' },     // 'Independence Day' — free text, may be blank
      }],
      default: [],
    },
    // LEGACY, superseded by holidayCalendar. Kept as a schema field ONLY so an org that has not yet
    // been migrated still reads its holidays (calendarSettings falls back to it) rather than
    // silently losing them — losing them would count every holiday as a working day and cut every
    // worker's day rate with nothing on screen to show for it. Delete this field, and the fallback,
    // once every org is migrated.
    holidays: { type: [String], default: [] },       // ISO 'yyyy-mm-dd'
    stockHorizonDays: { type: Number, default: 3 },  // shortfall look-ahead; set >= outsource lead
    runHorizonDays: { type: Number, default: 3 },    // miller/siever consolidated-run "to do now" horizon
    // Milling Planner horizon: only orders dispatching within this many days feed the milling
    // proposals (don't mill too far ahead). Effectively clamped >= leadTimeOffsetDays.milling at read
    // time, so an order never enters the window already past its last-millable day.
    millingHorizonDays: { type: Number, default: 5 },
    // Milling Plan variance alert: a day's committed target vs actual milled that misses by at least
    // this % (AND at least 100kg — a fixed floor, not admin-configurable, so a trivial target doesn't
    // page anyone) emails plant_manager/ops_manager. See services/millingSnapshot.ts.
    millingVarianceThresholdPct: { type: Number, default: 10 },
    // IST day-key of the last EOD snapshot+variance sweep that actually evaluated variance for this org
    // (mirrors lastComplianceDigestOn's once-per-day claim) — set only once flags for the day have been
    // decided, so a retried/duplicate cron fire the same day can't double-email.
    lastMillingVarianceCheckOn: String,
    // Lot-expiry "expiring soon" window (days). One org-level default; a lot within this many
    // days of its expiresAt shows amber on stock pages. Hard-block happens at expiry, not here.
    expiryWarnDays: { type: Number, default: 14 },
    psdCheckIntervalHours: { type: Number, default: 2 },
    hygieneCheckIntervalMinutes: { type: Number, default: 90 },
    hygieneEscalationMinutes: { type: Number, default: 30 },
    absenteeismGracePeriodMinutes: { type: Number, default: 30 },
    jobAtRiskHoursBeforeDeadline: { type: Number, default: 4 },
    millTempMaxC: { type: Number, default: 50 },
    poEmailAddress: String,   // legacy single address (retained; still folded into recipients below)
    // Recipients notified on PO lifecycle events (raised-for-approval, approved, stock-received).
    // Plant-manager-editable on the System Admin page. Empty ⇒ no emails are sent.
    poNotifyEmails: { type: [String], default: [] },
    // Accounts-receivable/payable: internal recipients for the daily AR/AP digest, and default payment
    // terms (net days) applied when a specific client/vendor hasn't set its own.
    financeNotifyEmails: { type: [String], default: [] },
    // Extra recipients for the per-payment payable due-date alerts (T-1 + T-0), on top of the
    // plant-manager financeNotifyEmails. E.g. accounting@millstory.in. Plant-manager-editable.
    payableAlertEmails: { type: [String], default: [] },
    defaultReceivableTermsDays: { type: Number, default: 0 },
    defaultPayableTermsDays: { type: Number, default: 0 },
    // Manual "cash on hand" for the cash-flow projected running balance (we can't read the bank).
    cashOnHand: { type: Number },
    cashOnHandAsOf: { type: Date },
    // Per-day watermark (IST yyyy-mm-dd) for the po_uncoverable coverage digest — the shortage sweep
    // that hosts it fires every 10 min, so this claim caps the digest at one email per org per day.
    lastCoverageDigestOn: { type: String },
    // Per-day watermark (IST yyyy-mm-dd) for the compliance/upkeep digest — the daily overdue sweep
    // that hosts it can be triggered more than once, so this claim caps the digest at one per org/day.
    lastComplianceDigestOn: { type: String },
    // Single mailbox that receives reimbursement workflow notifications (submitted / approved / paid).
    // Plant-manager-editable on the System Admin page. Empty ⇒ accounting copies are not sent.
    accountingEmail: { type: String, default: '' },
    // Configurable expense categories for reimbursement line items — the seed of the expense
    // classification layer (future per-category reports / financial statements). `key` is stable;
    // `label` is what users pick and is snapshotted onto each line; deactivating hides a category
    // from new claims without touching historical snapshots.
    expenseCategories: {
      type: [new mongoose.Schema({
        key: { type: String, required: true },
        label: { type: String, required: true },
        active: { type: Boolean, default: true },
        // Where this category may be picked. Empty/absent → usable everywhere (legacy safety).
        usableFor: { type: [String], default: ['expense'] },   // 'expense' | 'reimbursement'
        // SP3 profitability hook (config-only in SP1): direct=client-attributable,
        // overhead=allocate by revenue, excluded=keep out of margin.
        costType: { type: String, enum: ['direct', 'overhead', 'excluded'], default: 'overhead' },
        // Detailed-P&L mapping (services/pnl.ts): which P&L line this category feeds. See
        // services/pnlLines.ts MIS_LINE_KEYS. Default 'excluded' so an untagged category never
        // silently books into a cost line. Independent of costType (which drives the older CM MIS).
        misLine: { type: String, default: 'excluded' },
        isTransfer: { type: Boolean, default: false },  // inter-account transfers — excluded from net
        // Cash-flow statement section (services/cashFlowStatement.ts): Operating/Investing/Financing.
        // Orthogonal to costType (accrual MIS) and misLine (detailed P&L) — this drives the CASH report.
        activity: { type: String, enum: ['operating', 'investing', 'financing'], default: 'operating' },
      }, { _id: false })],
      default: [],
    },
    // Configurable income categories for bank-statement money-in classification (mirrors
    // expenseCategories). `key` is stable; `label` is user-facing; deactivating hides a category
    // from new classification without touching historical snapshots.
    incomeCategories: {
      type: [new mongoose.Schema({
        key: String,
        label: String,
        active: { type: Boolean, default: true },
        isTransfer: { type: Boolean, default: false },  // inter-account transfers — excluded from net
        // Cash-flow statement section (see expenseCategories.activity above).
        activity: { type: String, enum: ['operating', 'investing', 'financing'], default: 'operating' },
      }, { _id: false })],
      default: [],
    },
    // Declared bank accounts, picked from a dropdown when uploading a statement so the same real
    // account always resolves to the same label. Identity is the `label` string (it is what the
    // BankStatement unique index {orgId, month, accountLabel} keys on) — a re-upload of the same
    // account/month then overwrites rather than spawning a second doc + double-counting the overlap.
    // Deactivating hides an account from the upload dropdown without touching committed statements.
    bankAccounts: {
      type: [new mongoose.Schema({
        label: { type: String, required: true },
        active: { type: Boolean, default: true },
      }, { _id: false })],
      default: [],
    },
    // Inbound-email GRN automation: forward a vendor challan to a dedicated address and MFlow parses
    // the PDF and auto-files the GRN. `address` is the receiving mailbox that maps mail → THIS org
    // (Resend routes any address at the receiving domain to one webhook, so the recipient is how we
    // know which org). `allowedSenders` is the trust allowlist — a full email (jo@acme.com) or a
    // whole domain (@acme.com); mail from anyone else is not auto-filed. Empty/disabled ⇒ inbound
    // GRN is off for this org and the webhook ignores its mail.
    inboundGrn: {
      enabled: { type: Boolean, default: false },
      address: { type: String, default: '' },
      allowedSenders: { type: [String], default: [] },
      // Subset of allowedSenders whose GRN arrives as an Excel sheet (mapped-column parse), not a PDF.
      // Same match form as allowedSenders (full email or @domain). Everyone else stays PDF + Claude.
      xlsxSenders: { type: [String], default: [] },
    },
    // Inbound-email PO automation: forward a client PO to a dedicated address and MFlow parses the
    // PDF, then HOLDS it in a buffering draft for `bufferMinutes` (default 60) so several POs from the
    // same client for the same delivery day group into ONE run before jobs are created. Mirrors
    // inboundGrn: `address` maps mail → THIS org; `allowedSenders` is the trust allowlist (a full
    // email or a whole @domain). Because a human forwards the PO, the allowlist is the FORWARDING
    // mailbox — the client's own identity is read from the parsed PDF (GSTIN/name), which is what
    // grouping keys on. Empty/disabled ⇒ inbound PO is off and the webhook falls through to GRN.
    // Inbound-email channel SALES automation: forward a channel's periodic sell-through export
    // (FirstClub's "MTD Report" CSV) to a dedicated address and MFlow parses and files it. Mirrors
    // inboundGrn/inboundPo: `address` maps mail → THIS org, `allowedSenders` is the trust allowlist
    // (full email or @domain) — and because a human usually forwards these, the allowlist is the
    // FORWARDING mailbox. No LLM is involved: the export is a fixed-schema CSV.
    //
    // Re-forwarding is SAFE BY DESIGN. Rows are keyed (saleDate, channelSku, city), so overlapping
    // reports — the normal case, since each export restates the month so far — upsert onto the same
    // documents. Forward the whole backlog in any order; totals converge.
    inboundSales: {
      enabled: { type: Boolean, default: false },
      address: { type: String, default: '' },
      allowedSenders: { type: [String], default: [] },
      // Which channel's data arrives at this address (matches ChannelSale.channel).
      channel: { type: String, default: 'firstclub' },
    },
    // Daily Blinkit sales pulse (services/blinkitPulse.ts). MFlow logs in to Blinkit's partner portal as
    // `loginEmail`, downloads the sales CSV + stock on hand, and emails the pulse to `recipients`. When
    // the session has lapsed, the portal emails an OTP to `loginEmail`; a Gmail filter forwards it to
    // `otpAddress`, and only mail from `otpSenders` (full address or @domain) is read for a code.
    blinkitPulse: {
      enabled: { type: Boolean, default: false },
      loginEmail: { type: String, default: '' },
      otpAddress: { type: String, default: '' },
      otpSenders: { type: [String], default: [] },
      recipients: { type: [String], default: [] },
      // Stock section in the email. Off: Blinkit's stock report seems to miss its gourmet dark stores,
      // so its "out of stock" can be false. Snapshots are filed regardless (BlinkitStock).
      stockAlerts: { type: Boolean, default: false },
    },
    // Inbound DEBIT NOTES → credit notes awaiting confirmation (services/inboundDebitNote.ts). Claims mail at its
    // own `address`, OR at the inboundGrn address when the subject is a debit note — clients auto-forward
    // everything to one mailbox, so the subject is the only discriminator. `allowedSenders` adds to the GRN
    // allowlist for mail arriving via the GRN address. Runs BEFORE the GRN catch-all.
    inboundDebitNote: {
      enabled: { type: Boolean, default: false },
      address: { type: String, default: '' },
      allowedSenders: { type: [String], default: [] },
    },
    // Inbound PAYMENT ADVICES (services/inboundPayment.ts) — read off the inboundGrn address by their original
    // sender (Zoho for Noice, Eternal for Hyperpure/Blinkit). Off until the Payments screen is live (spec D13).
    inboundPayment: {
      enabled: { type: Boolean, default: false },
    },
    inboundPo: {
      enabled: { type: Boolean, default: false },
      address: { type: String, default: '' },
      allowedSenders: { type: [String], default: [] },
      // The grouping/wait window: how long a buffering run stays open (from the FIRST PO) before it is
      // promoted to job creation. Fixed from the first PO — later POs join without extending it.
      bufferMinutes: { type: Number, default: 60 },
    },
    // Geo-fenced attendance. `lat`/`lng` is the mill ENTRY GATE — where people physically stand
    // when they punch — not the building centroid: centring on the gate is what minimises
    // false-'outside' verdicts, and a false 'outside' costs a supervisor a phone call.
    // Location never blocks a punch; it only classifies it (see services/attendance.ts).
    attendance: {
      enabled: { type: Boolean, default: false },
      lat: { type: Number },
      lng: { type: Number },
      // Deliberately generous. A metal-roofed mill gives 50–200 m of GPS error, so a tight fence
      // turns honest punches into a full review queue.
      radiusM: { type: Number, default: 200 },
      // A fix vaguer than this is 'unknown', never 'outside' — "we don't know where they were"
      // must not become "they weren't here".
      minAccuracyM: { type: Number, default: 500 },
      shiftStartMinutes: { type: Number, default: 540 },   // 09:00 local
      shiftEndMinutes: { type: Number, default: 1080 },    // 18:00 local
      arrivalGraceMinutes: { type: Number, default: 15 },
      // Below this, extra minutes are not overtime — otherwise punching out 7 min late spawns an
      // approval for two people.
      otThresholdMinutes: { type: Number, default: 30 },
      // Hard enforcement, added 2026-08-05 at Tahsin's request — this REVERSES the original
      // "a punch is never blocked" rule, deliberately and with the tradeoff understood.
      //   enforceRadius   — refuse a punch whose location is confirmed outside the fence.
      //   requireLocation — additionally refuse a punch with no usable location, closing the
      //                     "switch location off and punch from anywhere" bypass. On since
      //                     2026-08-05: MillStory confirmed a good fix under the mill's metal
      //                     roof, so the indoor-GPS argument for allowing it doesn't apply.
      // Both live here rather than in code so backing out is a settings change, not a redeploy.
      // A refused worker is not stranded: a supervisor can still mark them in from Attendance Review.
      enforceRadius: { type: Boolean, default: true },
      requireLocation: { type: Boolean, default: true },
      // Phase 2 payout inputs, configurable so the pay rules never need a deploy to tune.
      absenceDivisor: { type: Number, default: 26 },
      otMultiplier: { type: Number, default: 1 },
      // The first date payroll accounts for. Days before this are NEVER materialized, so the
      // supervisor's queue only ever contains days the feature was actually live for.
      //
      // Added 2026-08-06 after the first deploy manufactured 597 undecided days going back to
      // 22 June — 45 days of lookback applied to a period nobody was ever asked to confirm. That
      // both flooded the queue and produced a "550 days unconfirmed" alarm email that meant nothing.
      // Null means "no floor", which is only correct for an org that has always had this feature.
      dispositionsFrom: { type: String },        // 'YYYY-MM-DD'
      // Extra addresses for the daily nudge, beyond whoever holds a NUDGE_ROLE. Exists because the
      // useful audience isn't cleanly a role: the daily queue is supervisor work, but one manager
      // wants visibility without copying in every holder of a secondary ops_manager role.
      nudgeEmails: { type: [String], default: [] },
      // Send-once-per-day watermarks ('YYYY-MM-DD'), claimed atomically before sending. The sweep
      // runs on every boot and Cloud Run recycles instances constantly, so without these the same
      // nudge goes out on every cold start. See services/payrollNudge.ts.
      lastBacklogNudgeOn: { type: String },
      lastOtNudgeOn: { type: String },
    },
    // ── leave policy (monthly employees only) ────────────────────────────────
    //
    // A daily wager earns per day PRESENT, so leave of any kind already pays them nothing and a
    // balance would mean nothing. Everything here is read only for a monthly employee.
    //
    // Both accrual rates default to 0, deliberately: the deploy that ships this grants nobody any
    // leave until somebody sets a policy. That is the same reasoning as WorkerWage.absenceGraceDays
    // — a default that quietly hands the roster an allowance nobody decided on is a pay rise
    // nobody approved. Per-worker overrides live on WorkerWage (effective-dated).
    leave: {
      casualPerMonth: { type: Number, default: 0, min: 0, max: 31 },
      annualPerMonth: { type: Number, default: 0, min: 0, max: 31 },
      // Sick leave (added 2026-09-21, Shobhit). Mechanically identical to the other two — it
      // accrues monthly in arrears, is spent a day at a time, may go negative, and never lapses.
      // Deliberately NOT given its own rules (no certificate threshold, no separate approval
      // path): every extra rule is another thing the approver has to know, and the mill has not
      // asked for one. The field name follows the `<type>PerMonth` convention services/leave.ts
      // `rateField` derives, so nothing enumerates these.
      sickPerMonth: { type: Number, default: 0, min: 0, max: 31 },
      // The first month leave is ever accrued for. Days/months before this are never credited.
      //
      // This is a HARD FLOOR and it must be set before the feature is used in earnest, for exactly
      // the reason `attendance.dispositionsFrom` above exists: accrual is driven on read and walks
      // back to each worker's joining month, so without a floor the first page load back-credits
      // every month since each person joined and hands the whole roster a windfall. Null means "no
      // floor", which is only correct for an org that has always had this feature.
      accrualFrom: { type: String },              // 'YYYY-MM'
      // How far back a worker may claim a work-from-home day. Not unbounded: a WFH claim is a
      // payable day with no punches behind it, so it has to be made while somebody can still
      // remember whether it happened. A closed month is refused regardless of this number.
      wfhBackdateDays: { type: Number, default: 7, min: 0, max: 60 },
    },
  },
  isActive: { type: Boolean, default: true },
}, { timestamps: true })

export default mongoose.model('Organization', OrgSchema)
