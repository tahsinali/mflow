import { Router } from 'express'
import ProductLaunch from '../models/ProductLaunch'
import { LAUNCH_STAGES, LAUNCH_ITEM_STATUSES, STAGE_LABELS, type LaunchStage, type LaunchItemStatus } from '../constants/launchStages'
import { launchCounts, stageTone, resolveItemLink, seedItemsFromTemplate, isOverdue, daysLate } from '../services/productLaunch'
import { checkGoLiveConfig } from '../services/launchGoLive'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()
// Managers only — matching MANAGER_ROLES in routes/skuCatalog.ts. quality_manager is deliberately
// excluded (Tahsin's call): a launch is a commercial pipeline, not a quality record.
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
const isManager = (res: any) => MANAGER_ROLES.some(r => hasRole(res, r))

const str = (v: unknown) => String(v ?? '').trim()
const nullableStr = (v: unknown) => (str(v) || null)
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
        // Stored unresolved; substituted here, at read time, because clientSku/grainVariety usually
        // arrive weeks after the launch is created. An unresolved token yields no link.
        link: resolveItemLink(i.link, launch),
      })),
    }
  })
  return {
    _id: String(launch._id),
    name: launch.name, targetChannel: launch.targetChannel ?? '',
    clientGstin: launch.clientGstin ?? null,
    ownerUid: launch.ownerUid ?? '', ownerName: launch.ownerName ?? '',
    targetLaunchDate: launch.targetLaunchDate ?? null,
    status: launch.status, statusNote: launch.statusNote ?? '',
    clientSku: launch.clientSku ?? null, grainVariety: launch.grainVariety ?? null,
    goLiveOverride: launch.goLiveOverride ?? null,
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
    clientGstin: nullableStr(b.clientGstin),
    ownerUid: str(b.ownerUid),
    ownerName: str(b.ownerName),
    targetLaunchDate,
    clientSku: nullableStr(b.clientSku),
    grainVariety: nullableStr(b.grainVariety),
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
  if (b.clientGstin !== undefined) set.clientGstin = nullableStr(b.clientGstin)
  if (b.ownerUid !== undefined) set.ownerUid = str(b.ownerUid)
  if (b.ownerName !== undefined) set.ownerName = str(b.ownerName)
  if (b.clientSku !== undefined) set.clientSku = nullableStr(b.clientSku)
  if (b.grainVariety !== undefined) set.grainVariety = nullableStr(b.grainVariety)
  if (b.statusNote !== undefined) set.statusNote = str(b.statusNote)
  if (b.targetLaunchDate !== undefined) {
    const d = dateOrNull(b.targetLaunchDate)
    if (d === undefined) return res.status(400).json({ error: 'invalid_value' })
    set.targetLaunchDate = d
  }
  if (b.status !== undefined) {
    // 'live' is NOT settable here — it is the one transition that verifies config rows first.
    const allowed = ['active', 'parked', 'killed']
    if (!allowed.includes(str(b.status))) return res.status(400).json({ error: 'invalid_status' })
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
        link: str(b.link),                       // ad-hoc items accept a free-text link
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

// ---- go live ----------------------------------------------------------------------------------
// The one place this module can stop a half-configured product reaching the floor. Following the
// `possible_duplicate` idiom in routes/skuCatalog.ts, a 409 can be resubmitted with force:true —
// which records goLiveOverride so a knowingly incomplete go-live is auditable, not invisible.
router.post('/:id/go-live', requireAuth, async (req, res) => {
  if (!isManager(res)) return res.status(403).json({ error: 'forbidden' })
  const launch = await ProductLaunch.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
  if (!launch) return res.status(404).json({ error: 'not_found' })
  if (launch.status === 'live') return res.status(409).json({ error: 'already_live' })

  // Not forceable: with no SKU there is nothing to check against, and it is a five-second fix.
  if (!launch.clientSku) return res.status(409).json({ error: 'sku_not_linked' })

  const check = await checkGoLiveConfig(res.locals.orgId, launch)
  const force = req.body?.force === true
  if (!check.ok && !force) {
    return res.status(409).json({ error: 'config_incomplete', missing: check.missing, productionMode: check.productionMode })
  }

  const set: Record<string, unknown> = { status: 'live', updatedBy: res.locals.uid }
  set.goLiveOverride = check.ok ? null : {
    by: res.locals.uid, at: new Date(),
    reason: str(req.body?.reason),
    missing: check.missing.map(m => m.row),
  }
  const doc = await ProductLaunch.findOneAndUpdate(
    { _id: launch._id, orgId: res.locals.orgId }, { $set: set }, { new: true },
  ).lean()
  res.json(present(doc))
})

export default router
