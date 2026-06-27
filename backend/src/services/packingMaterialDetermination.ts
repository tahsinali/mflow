import PackingMaterial from '../models/PackingMaterial'

export type PackingCategory = 'printed_pouch' | 'blank_pouch' | 'jar' | 'front_label' | 'back_label' | 'jar_label' | 'consumable'
export interface ProposedPacking { name: string; category: PackingCategory; size: string | null }

// Heuristic classification of a packing-invoice line by keyword (no LLM call — packing descriptions
// are short and the reviewer confirms). Jar label → jar_label; jar → jar; pouch → blank_pouch;
// label → front_label; else consumable.
export function proposePacking(description: string): ProposedPacking {
  const d = description.toLowerCase()
  const isLabel = d.includes('label') || d.includes('sticker')
  const isJar = d.includes('jar') || d.includes('bottle')
  let category: PackingCategory = 'consumable'
  if (isJar && isLabel) category = 'jar_label'
  else if (isJar) category = 'jar'
  else if (d.includes('pouch') || d.includes('bag')) category = 'blank_pouch'
  else if (isLabel) category = 'front_label'
  const sizeMatch = d.match(/(\d+(?:\.\d+)?\s?(?:kg|g|ml|l))/)
  return {
    name: description.trim().replace(/\s+/g, ' ').slice(0, 80),
    category,
    size: sizeMatch ? sizeMatch[1].replace(/\s/g, '') : null,
  }
}

// Match the line to an existing packing material by (case-insensitive) exact name; else propose new.
export async function determinePackingLine(orgId: string, description: string) {
  const proposed = proposePacking(description)
  const existing = await PackingMaterial.findOne({
    orgId, name: new RegExp(`^${proposed.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
  }).select('_id').lean()
  return { materialId: existing ? String(existing._id) : null, proposed, isNew: !existing }
}
