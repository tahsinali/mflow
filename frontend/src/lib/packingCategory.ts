// Human-readable label for a PackingMaterial.category — so a "Sharbati 1kg" front label reads
// distinctly from the back label / pouch wherever only the name would otherwise show.
export const PACK_CAT_LABEL: Record<string, string> = {
  printed_pouch: 'printed pouch',
  blank_pouch: 'blank pouch',
  jar: 'jar',
  front_label: 'front label',
  back_label: 'back label',
  jar_label: 'jar label',
  consumable: 'consumable',
}
export const packCatLabel = (c?: string | null) => (c ? PACK_CAT_LABEL[c] ?? c.replace(/_/g, ' ') : '')
