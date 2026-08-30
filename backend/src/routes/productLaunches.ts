import { Router } from 'express'
import ProductLaunch from '../models/ProductLaunch'
import { LAUNCH_STAGES, LAUNCH_ITEM_STATUSES, LAUNCH_STATUSES, STAGE_LABELS, type LaunchStage, type LaunchItemStatus, type LaunchStatus } from '../constants/launchStages'
import { launchCounts, stageTone, itemLink, seedItemsFromTemplate, isOverdue, daysLate } from '../services/productLaunch'
import { requireAuth, hasRole } from '../middleware/auth'
import { NPD_ROLES } from '../services/roles'
import { sweepDueToday, sendWeeklyDigest } from '../services/launchNotify'
import Organization from '../models/Organization'

const router = Router()
// Who can OPEN the tracker. quality_manager is deliberately excluded (Tahsin's call): a launch is a
// commercial pipeline, not a quality record. Distinct from who gets EMAILED about it — the nudges
// and weekly digest go to npd_manager alone (NPD_NOTIFY_ROLES in services/roles.ts).
const isManager = (res: any) => NPD_ROLES.some(r => hasRole(res, r))

const str = (v: unknown) => String(v ?? '').trim()
// A link is either an in-app path or an external http(s) URL — nothing else. This is a security
// gate, not tidiness: the value is rendered into an href, so a `javascript:` or `data:` URL would
// be a script-injection vector. Anything else is stored as '' (no link) rather than rejected.
const safeLink = (v: unknown) => {
  const l = str(v)
  return /^\/(?!\/)/.test(l) || /^https?:\/\//i.test(l) ? l : ''
}
const dateOrNull = (v: unknown) => {
  if (v === null || v === undefined || v === '') return null
  const d = new Date(String(v))
  return Number.isNaN(d.getTime()) ? undefined : d      // undefined = invalid, caller 400s
}

// ---- read model -------------------------------------------------------------------------------
// Tone + counts are computed SERVER-SIDE and returned on the payload, so the page renders the board
// with no client-side date logic.
function present(launch: any, now = new Date()) {
  const items = (launch.items ?? []) as any[]
  const stages = LAUNCH_STAGES.map((stage: LaunchStage) => {
    const mine = items.filter(i => i.stage === stage)
    const live = mine.filter(i => i.status !== 'na')
    return {
      stage,
      label: STAGE_LABELS[stage],
      tone: stageTone(mine, now),
      done: live.filter(i => i.status === 'done').length,
      total: live.length,
      items: mine.map(i => ({
        key: i.key, stage: i.stage, title: i.title, status: i.status,
        ownerUid: i.ownerUid ?? '', ownerName: i.ownerName ?? '',
        dueDate: i.dueDate ?? null, notes: i.notes ?? '', blockedReason: i.blockedReason ?? '',
        completedAt: i.completedAt ?? null, completedBy: i.completedBy ?? null,
        overdue: isOverdue(i, now),
        daysLate: daysLate(i, now),
        link: itemLink(i.link),
      })),
    }
  })
  return {
    _id: String(launch._id),
    name: launch.name, targetChannel: launch.targetChannel ?? '', category: launch.category ?? '',
    ownerUid: launch.ownerUid ?? '', ownerName: launch.ownerName ?? '',
    targetLaunchDate: launch.targetLaunchDate ?? null,
    status: launch.status, statusNote: launch.statusNote ?? '',
    counts: launchCounts(items, now),
    stages,
  }
}

// ---- list -------------------------------------------------------------------------------------
router.get('/', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const all = await ProductLaunch.find({ orgId: res.locals.orgId })
    .sort({ targetLaunchDate: 1, createdAt: -1 }).limit(500).lean()
  const statusCounts = { active: 0, live: 0, parked: 0, killed: 0 } as Record<string, number>
  for (const l of all) statusCounts[String(l.status)] = (statusCounts[String(l.status)] ?? 0) + 1
  const wanted = str(req.query.status)
  const now = new Date()
  const launches = all.filter(l => !wanted || String(l.status) === wanted).map(l => present(l, now))
  res.json({ launches, statusCounts })
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const doc = await ProductLaunch.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean()
  if (!doc) return res.status(404).json({ error: 'not_found' })
  res.json(present(doc))
})

// ---- create -----------------------------------------------------------------------------------
router.post('/', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const name = str(b.name)
  if (!name) return res.status(400).json({ error: 'invalid_value' })
  const targetLaunchDate = dateOrNull(b.targetLaunchDate)
  if (targetLaunchDate === undefined) return res.status(400).json({ error: 'invalid_value' })

  // Explicit field allowlist — orgId/createdBy come from the token, never the body.
  const doc = await ProductLaunch.create({
    orgId: res.locals.orgId,
    name,
    targetChannel: str(b.targetChannel),
    category: str(b.category),
    ownerUid: str(b.ownerUid),
    ownerName: str(b.ownerName),
    targetLaunchDate,
    items: seedItemsFromTemplate(),          // snapshot; editing the constant never rewrites this
    createdBy: res.locals.uid,
    updatedBy: res.locals.uid,
  })
  res.status(201).json(present(doc.toObject()))
})

// ---- patch launch -----------------------------------------------------------------------------
router.patch('/:id', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const set: Record<string, unknown> = { updatedBy: res.locals.uid }

  if (b.name !== undefined) {
    if (!str(b.name)) return res.status(400).json({ error: 'invalid_value' })
    set.name = str(b.name)
  }
  if (b.targetChannel !== undefined) set.targetChannel = str(b.targetChannel)
  if (b.category !== undefined) set.category = str(b.category)
  if (b.ownerUid !== undefined) set.ownerUid = str(b.ownerUid)
  if (b.ownerName !== undefined) set.ownerName = str(b.ownerName)
  if (b.statusNote !== undefined) set.statusNote = str(b.statusNote)
  if (b.targetLaunchDate !== undefined) {
    const d = dateOrNull(b.targetLaunchDate)
    if (d === undefined) return res.status(400).json({ error: 'invalid_value' })
    set.targetLaunchDate = d
  }
  if (b.status !== undefined) {
    // Including 'live': marking a launch live is a plain status flip. This tracker deliberately
    // verifies nothing against MFlow's config rows — see models/ProductLaunch.ts.
    if (!LAUNCH_STATUSES.includes(str(b.status) as LaunchStatus)) return res.status(400).json({ error: 'invalid_status' })
    set.status = str(b.status)
  }

  const doc = await ProductLaunch.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId }, { $set: set }, { new: true },
  ).lean()
  if (!doc) return res.status(404).json({ error: 'not_found' })
  res.json(present(doc))
})

// ---- items ------------------------------------------------------------------------------------
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'item'

router.post('/:id/items', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const title = str(b.title)
  const stage = str(b.stage) as LaunchStage
  if (!title || !LAUNCH_STAGES.includes(stage)) return res.status(400).json({ error: 'invalid_value' })
  const dueDate = dateOrNull(b.dueDate)
  if (dueDate === undefined) return res.status(400).json({ error: 'invalid_value' })

  const doc = await ProductLaunch.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!doc) return res.status(404).json({ error: 'not_found' })

  const taken = new Set((doc.get('items') as any[]).map(i => i.key))
  const base = slugify(title)
  let key = base
  for (let n = 2; taken.has(key); n++) key = `${base}_${n}`

  await ProductLaunch.updateOne(
    { _id: doc._id, orgId: res.locals.orgId },
    {
      $push: { items: {
        key, stage, title, status: 'open',
        ownerUid: str(b.ownerUid), ownerName: str(b.ownerName),
        dueDate, notes: str(b.notes), blockedReason: '',
        link: safeLink(b.link),                  // in-app path or external URL (Canva, Figma, Drive)
      } },
      $set: { updatedBy: res.locals.uid },
    },
  )
  const fresh = await ProductLaunch.findById(doc._id).lean()
  res.status(201).json({ key, launch: present(fresh) })
})

router.patch('/:id/items/:key', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const set: Record<string, unknown> = { updatedBy: res.locals.uid }

  if (b.status !== undefined) {
    const s = str(b.status) as LaunchItemStatus
    if (!LAUNCH_ITEM_STATUSES.includes(s)) return res.status(400).json({ error: 'invalid_status' })
    set['items.$[it].status'] = s
    // Completion stamps are derived from the status, never sent by the client.
    set['items.$[it].completedAt'] = s === 'done' ? new Date() : null
    set['items.$[it].completedBy'] = s === 'done' ? res.locals.uid : null
    // Leaving 'blocked' clears the reason, so a stale one can't linger on an open item.
    if (s !== 'blocked' && b.blockedReason === undefined) set['items.$[it].blockedReason'] = ''
  }
  if (b.ownerUid !== undefined) set['items.$[it].ownerUid'] = str(b.ownerUid)
  if (b.ownerName !== undefined) set['items.$[it].ownerName'] = str(b.ownerName)
  if (b.notes !== undefined) set['items.$[it].notes'] = str(b.notes)
  if (b.blockedReason !== undefined) set['items.$[it].blockedReason'] = str(b.blockedReason)
  // Editable: this is how a Canva/Figma link gets attached to an artwork task after the fact.
  if (b.link !== undefined) set['items.$[it].link'] = safeLink(b.link)
  if (b.title !== undefined) {
    if (!str(b.title)) return res.status(400).json({ error: 'invalid_value' })
    set['items.$[it].title'] = str(b.title)
  }
  if (b.dueDate !== undefined) {
    const d = dateOrNull(b.dueDate)
    if (d === undefined) return res.status(400).json({ error: 'invalid_value' })
    set['items.$[it].dueDate'] = d
  }

  // Atomic, scoped by orgId, targeted by arrayFilters — never read-modify-write.
  const doc = await ProductLaunch.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, 'items.key': req.params.key },
    { $set: set },
    { arrayFilters: [{ 'it.key': req.params.key }], new: true },
  ).lean()
  if (!doc) return res.status(404).json({ error: 'not_found' })
  res.json(present(doc))
})

router.delete('/:id/items/:key', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const doc = await ProductLaunch.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, 'items.key': req.params.key },
    { $pull: { items: { key: req.params.key } }, $set: { updatedBy: res.locals.uid } },
    { new: true },
  ).lean()
  if (!doc) return res.status(404).json({ error: 'not_found' })
  res.json(present(doc))
})

// ---- sweeps ------------------------------------------------------------------------------------
// Two entry paths, the convention every other sweep in this app follows (cf. routes/labOrders.ts):
//   1. Cron: Cloud Scheduler sends `x-cron-secret: <CRON_SECRET>` -> run every org.
//   2. A signed-in NPD/manager user -> their own org only, so the mail can be tested by hand.
// requireAuth is invoked EXPLICITLY on the second path rather than mounted on the route: without it
// res.locals.roles is undefined and the role check would throw on an unauthenticated POST.
const runSweep = (run: (orgId: string) => Promise<unknown>) => async (req: any, res: any) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    const orgs = await Organization.find({}).select('slug').lean()
    const results = []
    for (const o of orgs as any[]) results.push(await run(o.slug))
    return res.json({ results })
  }
  requireAuth(req, res, async () => {
    if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
    res.json({ results: [await run(res.locals.orgId)] })
  })
}

/** Nudge every task falling due TODAY that is still open - owner + NPD manager. Once per day. */
router.post('/sweep', runSweep(orgId => sweepDueToday(orgId)))

/** Monday-morning summary to the NPD manager. */
router.post('/weekly-digest', runSweep(orgId => sendWeeklyDigest(orgId)))

export default router
