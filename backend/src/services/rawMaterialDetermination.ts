import Anthropic from '@anthropic-ai/sdk'
import RawMaterial from '../models/RawMaterial'
import Vendor from '../models/Vendor'

export interface ProposedMaterial { name: string; varietyKey: string; category: 'grain' | 'additive' | 'other' }

// First alphabetic token, lowercased — the heuristic varietyKey when the LLM is unavailable.
function heuristicVarietyKey(description: string): string {
  const m = description.toLowerCase().match(/[a-z]+/)
  return m ? m[0] : ''
}

export async function proposeRawMaterial(description: string): Promise<ProposedMaterial> {
  const fallback: ProposedMaterial = {
    name: description.trim().replace(/\s+/g, ' ').slice(0, 80),
    varietyKey: heuristicVarietyKey(description), category: 'grain',
  }
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return fallback
  const prompt = `Map this vendor invoice line to a raw-material catalog entry.
Return ONLY JSON: {"name": string, "varietyKey": string, "category": "grain"|"additive"|"other"}.
- varietyKey = short lowercase hyphenated key for the material (e.g. "sharbati","wheat","ragi","turmeric","makhana"); the stable identity used to match future invoices.
- name = a clean catalog name (e.g. "Wheat Sharbati").
- category = "grain" for cereals/pulses milled or repacked; "additive" for spices/additives; "other" otherwise.
Invoice line (may be garbled): "${description.replace(/"/g, "'")}"`
  try {
    const client = new Anthropic({ apiKey })
    const resp = await client.messages.create({ model: 'claude-haiku-4-5', max_tokens: 200,
      messages: [{ role: 'user', content: prompt }] })
    const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
    const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    const category = ['grain', 'additive', 'other'].includes(j.category) ? j.category : 'grain'
    return {
      name: (j.name as string)?.trim() || fallback.name,
      varietyKey: (j.varietyKey as string)?.trim().toLowerCase() || fallback.varietyKey,
      category,
    }
  } catch (e) {
    console.error('[raw determine] LLM failed, using heuristic', e)
    return fallback
  }
}

// Match the proposed varietyKey against the org catalog. Found → matched; absent → new.
export async function determineRawMaterialLine(orgId: string, description: string) {
  const proposed = await proposeRawMaterial(description)
  const existing = proposed.varietyKey
    ? await RawMaterial.findOne({ orgId, varietyKey: proposed.varietyKey }).select('_id').lean()
    : null
  return { rawMaterialId: existing ? String(existing._id) : null, proposed, isNew: !existing }
}

// Find a vendor by GSTIN (else by name) in the org, or create one. Mirrors ClientSkuMapping's
// learn-on-first-sight, vendor-side.
export async function ensureVendor(orgId: string, name: string, gstin: string | undefined, byUid: string): Promise<{ _id: string }> {
  const query = gstin ? { orgId, gstin } : { orgId, name }
  const existing = await Vendor.findOne(query).select('_id').lean()
  if (existing) return { _id: String(existing._id) }
  const created = await Vendor.create({ orgId, name: name || 'Unknown vendor', gstin: gstin || undefined, createdBy: byUid })
  return { _id: String(created._id) }
}
