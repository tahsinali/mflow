import { Router } from 'express'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { parseLogoDataUrl, pickCompanyFields } from '../services/companyProfile'

const router = Router()

// Shape the stored company sub-doc into a response, exposing the logo as a data URL for preview.
function toResponse(company: any) {
  const c = company ?? {}
  const logoDataUrl = c.logo?.data ? `data:${c.logo.contentType};base64,${c.logo.data}` : null
  return {
    legalName: c.legalName ?? '', gstin: c.gstin ?? '', pan: c.pan ?? '',
    billingAddress: c.billingAddress ?? '', shippingAddress: c.shippingAddress ?? '',
    shippingSameAsBilling: c.shippingSameAsBilling ?? true,
    contactPhone: c.contactPhone ?? '', contactEmail: c.contactEmail ?? '',
    website: c.website ?? '', cin: c.cin ?? '',
    stateName: c.stateName ?? '', cityName: c.cityName ?? '',
    logoDataUrl,
  }
}

// GET /org/run-config — client-readable org settings the floor queue needs (any authed role).
// Currently just the consolidated-run horizon (how many days of upcoming orders fold into the
// miller/siever "to do now" run card).
router.get('/run-config', requireAuth, async (_req, res) => {
  const org = await Organization.findOne({ slug: res.locals.orgId }).lean()
  const s = (org as any)?.settings ?? {}
  res.json({ runHorizonDays: s.runHorizonDays ?? 3 })
})

// GET /org/company — the editable company profile (plant_manager only).
router.get('/company', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId }).lean()
    res.json(toResponse((org as any)?.company))
  } catch (err) {
    console.error('[org company get]', err)
    res.status(400).json({ error: 'org_company_get_failed' })
  }
})

// PATCH /org/company — update text fields and (optionally) the logo via a base64 data URL.
// Pass logoDataUrl: null to clear the logo; omit it to leave the logo unchanged.
router.patch('/company', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  try {
    const set: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(pickCompanyFields(req.body ?? {}))) set[`company.${k}`] = v

    if ('logoDataUrl' in (req.body ?? {})) {
      const raw = (req.body as Record<string, unknown>).logoDataUrl
      if (raw === null || raw === '') {
        set['company.logo'] = null
      } else if (typeof raw === 'string') {
        const parsed = parseLogoDataUrl(raw)
        if (!parsed.ok) return res.status(400).json({ error: parsed.error })
        set['company.logo'] = parsed.logo
      } else {
        return res.status(400).json({ error: 'logo_format' })
      }
    }

    const org = await Organization.findOneAndUpdate(
      { slug: res.locals.orgId }, { $set: set }, { new: true }).lean()
    if (!org) return res.status(404).json({ error: 'org_not_found' })
    res.json(toResponse((org as any).company))
  } catch (err) {
    console.error('[org company patch]', err)
    res.status(400).json({ error: 'org_company_update_failed' })
  }
})

export default router
