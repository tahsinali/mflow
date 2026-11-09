import { Router, type Response } from 'express'
import mongoose from 'mongoose'
import PlannerFamily from '../models/PlannerFamily'
import PlannerTeam from '../models/PlannerTeam'
import PlannerSettings from '../models/PlannerSettings'
import PlannerProduct from '../models/PlannerProduct'
import RhythmSlot from '../models/RhythmSlot'
import PlanCell from '../models/PlanCell'
import { requireAuth, hasRole } from '../middleware/auth'
import { loadPlannerConfig, familyDto, teamDto, settingsDto, plannerSettings, hrHours } from '../services/plannerConfig'
import { plannerRoster, plannerToday } from '../services/plannerBoard'
import { OPTIONAL_STEPS, ROLL_SUFFIX, baseSku, isGuest, normalizeGuest } from '../services/plannerMath'
import { shiftDate } from '../services/attendanceCalendar'
import { knownGuests } from '../services/plannerCrews'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { shortNameMap } from '../services/clientShortNames'
import { tidyClientName } from '../services/plannerDemand'

// The Task Planner's set-up: families, teams, machines + buffer, and the weekly rhythm (rhythm plan
// decisions 4, 9, 10). Same edit roles as the planner itself. Every write is an explicit allowlist.
const router = Router()
const EDIT_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const canEdit = (res: Response) => EDIT_ROLES.some(r => hasRole(res, r))
const isId = (s: unknown): s is string => typeof s === 'string' && mongoose.isValidObjectId(s)
const num = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max
const text = (s: unknown, max: number): s is string => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max

/** A list of people: Firebase uids or 'name:<Name>'. null = malformed. */
function people(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > 30) return null
  const out: string[] = []
  for (const a of raw) {
    if (typeof a !== 'string' || !a || a.length > 128) return null
    const v = isGuest(a) ? normalizeGuest(a) : a
    if (!v) return null
    if (!out.includes(v)) out.push(v)
  }
  return out
}
const person = (raw: unknown): string | null | undefined => (raw === null ? null : people([raw])?.[0])

router.get('/setup', requireAuth, async (_req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId as string
  try {
    const { today } = await plannerToday(orgId)
    const [cfg, slots, products, roster, recent, hr, maps, shortNames] = await Promise.all([
      loadPlannerConfig(orgId),
      RhythmSlot.find({ orgId }).sort({ weekday: 1, createdAt: 1 }).lean(),
      PlannerProduct.find({ orgId }).select('ourSku displayName familyId onRolls packSizeGrams').sort({ displayName: 1 }).lean(),
      plannerRoster(orgId, [today]),
      knownGuests(orgId, today),
      hrHours(orgId, [today]),
      ClientSkuMapping.find({ orgId, ourSku: { $ne: null } }).select('ourSku clientGstin clientName onRolls').lean() as Promise<any[]>,
      shortNameMap(orgId),
    ])
    // How each client's version of a product is packed on the FFS: from film (rolls, auto) or pre-made pouches.
    const packing = new Map<string, Map<string, { clientGstin: string; client: string; onRolls: boolean }>>()
    for (const m of maps) {
      const row = packing.get(m.ourSku) ?? new Map()
      const prev = row.get(m.clientGstin)
      row.set(m.clientGstin, { clientGstin: m.clientGstin, client: shortNames.get(m.clientGstin) || tidyClientName(m.clientName ?? m.clientGstin), onRolls: !!m.onRolls || !!prev?.onRolls })
      packing.set(m.ourSku, row)
    }
    res.json({
      // Each employee's shift length and weekly off day from HR, for the rhythm's per-day totals.
      hr: Object.fromEntries([...(hr.get(today.slice(0, 7)) ?? new Map())]),
      ...cfg,
      rhythm: slots.map(slotDto),
      products: (products as any[]).map(p => ({ ourSku: p.ourSku, displayName: p.displayName, familyId: p.familyId ?? null, onRolls: !!p.onRolls, packSizeGrams: p.packSizeGrams ?? null,
        packing: [...(packing.get(baseSku(p.ourSku))?.values() ?? [])].sort((a, b) => a.client.localeCompare(b.client)) })),
      people: roster,
      guests: recent as string[],
    })
  } catch (err) { console.error('[planner] setup load failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

// ---- families ------------------------------------------------------------------------------------------
function parseFamily(b: any): Record<string, unknown> | null {
  if (!b || typeof b !== 'object' || !text(b.name, 40)) return null
  if (b.teamId !== null && b.teamId !== undefined && !isId(b.teamId)) return null
  if (!Array.isArray(b.steps) || !b.steps.every((s: unknown) => (OPTIONAL_STEPS as readonly unknown[]).includes(s))) return null
  if (!['hand', 'ffs', 'small'].includes(b.filling)) return null
  const r = b.rates ?? {}
  const keys = ['stickering', 'batch_coding', 'grinding', 'mixing', 'hand_filling'] as const
  // Speeds can be below 1 (e.g. grinding 0.5 kg/h) but never 0: they divide the work.
  if (!keys.every(k => num(r[k], 0.01, 100_000))) return null
  // making came later: a page from before it sends none, and the stored speed stays.
  if (r.making !== undefined && !num(r.making, 0.01, 100_000)) return null
  const raw = person(b.buyers?.raw ?? null), pack = person(b.buyers?.pack ?? null)
  if (raw === undefined || pack === undefined) return null
  // Left out = unchanged (a page from before this field keeps the stored value).
  if (b.fillAhead !== undefined && b.fillAhead !== null && !(Number.isInteger(b.fillAhead) && b.fillAhead >= 0 && b.fillAhead <= 14)) return null
  return {
    name: b.name.trim(), teamId: b.teamId ?? null, steps: [...new Set(b.steps as string[])], filling: b.filling,
    rates: { ...Object.fromEntries(keys.map(k => [k, r[k]])), ...(r.making !== undefined ? { making: r.making } : {}) }, buyers: { raw, pack },
    ...(num(b.sort, -1000, 1000) ? { sort: b.sort } : {}),
    ...(b.fillAhead !== undefined ? { fillAhead: b.fillAhead } : {}),
  }
}
async function teamOk(orgId: string, teamId: unknown) {
  return !teamId || !!(await PlannerTeam.exists({ orgId, _id: teamId }))
}

router.post('/families', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const f = parseFamily(req.body)
  if (!f) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    if (!(await teamOk(orgId, f.teamId))) return res.status(400).json({ error: 'unknown_team' })
    res.json(familyDto(await PlannerFamily.create({ ...f, orgId })))
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ error: 'duplicate_name' })
    console.error('[planner] family create failed', err); res.status(500).json({ error: 'planner_setup_failed' })
  }
})

router.put('/families/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const f = parseFamily(req.body)
  if (!f || !isId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    if (!(await teamOk(orgId, f.teamId))) return res.status(400).json({ error: 'unknown_team' })
    const doc = await PlannerFamily.findOneAndUpdate({ orgId, _id: req.params.id }, { $set: f }, { new: true }).lean()
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json(familyDto(doc))
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ error: 'duplicate_name' })
    console.error('[planner] family save failed', err); res.status(500).json({ error: 'planner_setup_failed' })
  }
})

// The families' order (Families tab ↑ / ↓): sort = position. It orders the rhythm's slots within each day.
router.post('/families/order', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const ids = req.body?.ids
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(isId)) return res.status(400).json({ error: 'invalid_value' })
  try {
    await PlannerFamily.bulkWrite(ids.map((id: string, i: number) => ({ updateOne: { filter: { orgId: res.locals.orgId, _id: id }, update: { $set: { sort: i } } } })))
    res.json({ ok: true })
  } catch (err) { console.error('[planner] family order failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// Deleting a family leaves its products unassigned (they keep their plan) and drops its rhythm slots.
router.delete('/families/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  if (!isId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    const doc = await PlannerFamily.findOneAndDelete({ orgId, _id: req.params.id }).lean()
    if (!doc) return res.status(404).json({ error: 'not_found' })
    await Promise.all([
      PlannerProduct.updateMany({ orgId, familyId: req.params.id }, { $set: { familyId: null } }),
      RhythmSlot.deleteMany({ orgId, familyId: req.params.id }),
    ])
    res.json({ ok: true })
  } catch (err) { console.error('[planner] family delete failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// Put a product in a family (or none). Its rolls twin follows, so both are planned together.
router.put('/products/:ourSku/family', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const familyId = req.body?.familyId
  if (familyId !== null && !isId(familyId)) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  const base = baseSku(String(req.params.ourSku))
  try {
    if (familyId && !(await PlannerFamily.exists({ orgId, _id: familyId }))) return res.status(404).json({ error: 'not_found' })
    const r = await PlannerProduct.updateMany({ orgId, ourSku: { $in: [base, base + ROLL_SUFFIX] } }, { $set: { familyId } })
    if (!r.matchedCount) return res.status(404).json({ error: 'unknown_product' })
    res.json({ ok: true, updated: r.modifiedCount })
  } catch (err) { console.error('[planner] product family failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// One client's version of a product: packed from film (rolls, fully automatic) or pre-made pouches (semi).
// The same flag as SKU Catalog's "Packed from rolls (FFS)", set for every SKU that client has for this product.
router.put('/products/:ourSku/packing', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { clientGstin, onRolls } = req.body ?? {}
  if (typeof clientGstin !== 'string' || !clientGstin || typeof onRolls !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  try {
    const r = await ClientSkuMapping.updateMany({ orgId: res.locals.orgId, ourSku: baseSku(String(req.params.ourSku)), clientGstin }, { $set: { onRolls } })
    if (!r.matchedCount) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true, updated: r.modifiedCount })
  } catch (err) { console.error('[planner] packing failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// ---- teams ---------------------------------------------------------------------------------------------
// Buffers live on teams now. Once any team is saved, the old single org-wide buffer (which the config still
// lends to its team until then) is retired, so clearing a team's buffer really clears it.
async function dropLegacyBuffer(orgId: string) {
  await plannerSettings(orgId)
  await PlannerSettings.updateOne({ orgId, 'buffer.teamId': { $ne: null } }, { $set: { 'buffer.teamId': null } })
}
function parseTeam(b: any): Record<string, unknown> | null {
  if (!b || typeof b !== 'object' || !text(b.name, 40)) return null
  const members = people(b.members)
  if (!members) return null
  if (!Array.isArray(b.hours) || b.hours.length !== 7 || !b.hours.every((h: unknown) => num(h, 0, 24))) return null
  let buffer: { weekday: number | null; hours: number } = { weekday: null, hours: 0 }
  if (b.buffer != null) {
    if (!Number.isInteger(b.buffer.weekday) || !num(b.buffer.weekday, 0, 6) || !num(b.buffer.hours, 0, 24)) return null
    buffer = { weekday: b.buffer.weekday, hours: b.buffer.hours }
  }
  return { name: b.name.trim(), members, hours: b.hours, buffer, ...(num(b.sort, -1000, 1000) ? { sort: b.sort } : {}) }
}
router.post('/teams', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const t = parseTeam(req.body)
  if (!t) return res.status(400).json({ error: 'invalid_value' })
  try { const doc = await PlannerTeam.create({ ...t, orgId: res.locals.orgId }); await dropLegacyBuffer(res.locals.orgId); res.json(teamDto(doc)) }
  catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ error: 'duplicate_name' })
    console.error('[planner] team create failed', err); res.status(500).json({ error: 'planner_setup_failed' })
  }
})
router.put('/teams/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const t = parseTeam(req.body)
  if (!t || !isId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const doc = await PlannerTeam.findOneAndUpdate({ orgId: res.locals.orgId, _id: req.params.id }, { $set: t }, { new: true }).lean()
    if (!doc) return res.status(404).json({ error: 'not_found' })
    await dropLegacyBuffer(res.locals.orgId)
    res.json(teamDto(doc))
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ error: 'duplicate_name' })
    console.error('[planner] team save failed', err); res.status(500).json({ error: 'planner_setup_failed' })
  }
})
// The teams' order (Teams tab ↑ / ↓): the order of the lanes on each day of the rhythm.
router.post('/teams/order', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const ids = req.body?.ids
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(isId)) return res.status(400).json({ error: 'invalid_value' })
  try {
    await PlannerTeam.bulkWrite(ids.map((id: string, i: number) => ({ updateOne: { filter: { orgId: res.locals.orgId, _id: id }, update: { $set: { sort: i } } } })))
    res.json({ ok: true })
  } catch (err) { console.error('[planner] team order failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})
router.delete('/teams/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  if (!isId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    const doc = await PlannerTeam.findOneAndDelete({ orgId, _id: req.params.id }).lean()
    if (!doc) return res.status(404).json({ error: 'not_found' })
    await PlannerFamily.updateMany({ orgId, teamId: req.params.id }, { $set: { teamId: null } })
    res.json({ ok: true })
  } catch (err) { console.error('[planner] team delete failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// ---- machines + buffer ---------------------------------------------------------------------------------
router.put('/settings', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const ffsRows = b.ffs?.rates, smallRows = b.small?.rates
  const ok =
    Array.isArray(ffsRows) && ffsRows.length <= 20 && ffsRows.every((r: any) => num(r?.packSizeGrams, 1, 100_000) && num(r?.roll, 1, 100_000) && num(r?.pouch, 1, 100_000)) &&
    num(b.ffs?.changeoverHours, 0, 8) &&
    Array.isArray(smallRows) && smallRows.length <= 20 && smallRows.every((r: any) => num(r?.packSizeGrams, 1, 100_000) && num(r?.rate, 1, 100_000)) &&
    num(b.small?.dailyMax, 0, 1_000_000) &&
    (b.workdayHours === undefined || num(b.workdayHours, 1, 24))   // left out = unchanged (a page from before it)
  if (!ok) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    await plannerSettings(orgId)
    const doc = await PlannerSettings.findOneAndUpdate({ orgId }, { $set: {
      ffs: { rates: ffsRows.map((r: any) => ({ packSizeGrams: r.packSizeGrams, roll: r.roll, pouch: r.pouch })), changeoverHours: b.ffs.changeoverHours },
      small: { rates: smallRows.map((r: any) => ({ packSizeGrams: r.packSizeGrams, rate: r.rate })), dailyMax: b.small.dailyMax },
      ...(b.workdayHours !== undefined ? { workdayHours: b.workdayHours } : {}),
    } }, { new: true }).lean()
    res.json(settingsDto(doc))
  } catch (err) { console.error('[planner] settings save failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// ---- the weekly rhythm ---------------------------------------------------------------------------------
export const slotDto = (s: any) => ({
  id: String(s._id), weekday: s.weekday, kind: s.kind, familyId: s.familyId ?? null, step: s.step ?? null,
  how: s.how ?? 'hand', task: s.task ?? null, assignees: s.assignees ?? [], hours: s.hours, packSizes: s.packSizes ?? [],
})

/** Pack sizes in grams, in running order: whole numbers, no repeats, at most 10. Absent = none. null = malformed. */
function packSizesOf(raw: unknown): number[] | null {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > 10 || !raw.every(g => Number.isInteger(g) && g > 0 && g <= 100_000)) return null
  return new Set(raw).size === raw.length ? raw as number[] : null
}

async function parseSlot(orgId: string, b: any): Promise<Record<string, unknown> | 'invalid' | 'unknown_family'> {
  if (!b || typeof b !== 'object' || !Number.isInteger(b.weekday) || !num(b.weekday, 0, 6) || !num(b.hours, 0.25, 24)) return 'invalid'
  const assignees = people(b.assignees)
  if (!assignees) return 'invalid'
  if (b.kind === 'routine') {
    if (!text(b.task, 80)) return 'invalid'
    return { weekday: b.weekday, kind: 'routine', task: b.task.trim(), assignees, hours: b.hours, familyId: null, step: null, how: 'hand' }
  }
  if (b.kind !== 'work') return 'invalid'
  // One stickering / batch-coding slot for every family at once (all its products' pouch prep in one go).
  if (b.familyId === 'all') {
    if (!['stickering', 'batch_coding'].includes(b.step) || (b.how ?? 'hand') !== 'hand') return 'invalid'
    return { weekday: b.weekday, kind: 'work', familyId: 'all', step: b.step, how: 'hand', assignees, hours: b.hours, task: null }
  }
  if (!isId(b.familyId)) return 'invalid'
  const fam = await PlannerFamily.findOne({ orgId, _id: b.familyId }).lean() as any
  if (!fam) return 'unknown_family'
  const steps = [...(fam.steps ?? []), 'filling_casing']
  if (!steps.includes(b.step)) return 'invalid'
  // Filling: by hand always works; a machine only when it is the family's machine. Other steps are by hand.
  const how = b.how ?? 'hand'
  if (!['hand', 'ffs', 'small'].includes(how) || (how !== 'hand' && (b.step !== 'filling_casing' || how !== fam.filling))) return 'invalid'
  const packSizes = packSizesOf(b.packSizes)
  if (!packSizes || (packSizes.length && b.step !== 'filling_casing')) return 'invalid'
  return { weekday: b.weekday, kind: 'work', familyId: b.familyId, step: b.step, how, assignees, hours: b.hours, task: null, packSizes }
}

router.post('/rhythm', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId as string
  try {
    const s = await parseSlot(orgId, req.body)
    if (s === 'invalid') return res.status(400).json({ error: 'invalid_value' })
    if (s === 'unknown_family') return res.status(404).json({ error: 'unknown_family' })
    res.json(slotDto(await RhythmSlot.create({ ...s, orgId, updatedBy: res.locals.uid })))
  } catch (err) { console.error('[planner] slot create failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})
// Copy every slot of one weekday to other weekdays (build Monday once, copy it to the rest of the week).
// Adds by default; `replace` first clears the target days. Same people, hours, families and steps.
router.post('/rhythm/copy-day', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { from, to, replace } = req.body ?? {}
  const day = (d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6
  if (!day(from) || !Array.isArray(to) || !to.length || to.length > 6 || !to.every(day) || to.includes(from) || typeof replace !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    const src = await RhythmSlot.find({ orgId, weekday: from }).lean() as any[]
    const targets = [...new Set(to as number[])]
    if (replace) await RhythmSlot.deleteMany({ orgId, weekday: { $in: targets } })
    const docs = targets.flatMap(weekday => src.map(s => ({
      orgId, weekday, kind: s.kind, familyId: s.familyId ?? null, step: s.step ?? null, how: s.how ?? 'hand',
      task: s.task ?? null, assignees: s.assignees ?? [], hours: s.hours, packSizes: s.packSizes ?? [], updatedBy: res.locals.uid,
    })))
    if (docs.length) await RhythmSlot.insertMany(docs)
    res.json({ ok: true, copied: docs.length })
  } catch (err) { console.error('[planner] copy day failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

// Paste (many slots at once) and multi-delete on the Rhythm page — one request each, same checks as one slot.
router.post('/rhythm/batch', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.slots
  if (!Array.isArray(raw) || !raw.length || raw.length > 200) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    const parsed = []
    for (const b of raw) {
      const s = await parseSlot(orgId, b)
      if (s === 'invalid') return res.status(400).json({ error: 'invalid_value' })
      if (s === 'unknown_family') return res.status(404).json({ error: 'unknown_family' })
      parsed.push({ ...s, orgId, updatedBy: res.locals.uid })
    }
    res.json({ slots: (await RhythmSlot.insertMany(parsed)).map(slotDto) })
  } catch (err) { console.error('[planner] slot batch failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})
router.post('/rhythm/delete', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const ids = req.body?.ids
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every(isId)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const gone = await RhythmSlot.find({ orgId: res.locals.orgId, _id: { $in: ids } }).lean()
    await RhythmSlot.deleteMany({ orgId: res.locals.orgId, _id: { $in: ids } })
    res.json({ deleted: gone.map(slotDto) })   // what was removed, so the page can undo it
  } catch (err) { console.error('[planner] slot delete failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

router.put('/rhythm/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  if (!isId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  try {
    const s = await parseSlot(orgId, req.body)
    if (s === 'invalid') return res.status(400).json({ error: 'invalid_value' })
    if (s === 'unknown_family') return res.status(404).json({ error: 'unknown_family' })
    const doc = await RhythmSlot.findOneAndUpdate({ orgId, _id: req.params.id }, { $set: { ...s, updatedBy: res.locals.uid } }, { new: true }).lean()
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json(slotDto(doc))
  } catch (err) { console.error('[planner] slot save failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})
router.delete('/rhythm/:id', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  if (!isId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const r = await RhythmSlot.deleteOne({ orgId: res.locals.orgId, _id: req.params.id })
    if (!r.deletedCount) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) { console.error('[planner] slot delete failed', err); res.status(500).json({ error: 'planner_setup_failed' }) }
})

export default router
