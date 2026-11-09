// A task's link is either an in-app path ('/quality/lab-orders') or an external URL — a Canva or
// Figma document, a Drive folder. The two must render differently: an in-app path goes through
// react-router, while an external URL handed to <Link to=…> would be treated as a route and land on
// mflow.web.app/https://…, a 404. Hence one place that tells them apart.
//
// Artwork is the reason external links exist here. The real work happens in Canva, iterating in
// real time, so MFlow holds the link and never a copy: the link stays correct through every round,
// where a stored file would be stale the moment someone edited it.

export const isExternalLink = (link: string): boolean => /^https?:\/\//i.test(link)

const IN_APP: Record<string, string> = {
  '/intermediate-goods/config': 'Product Recipes',
  '/raw-materials/config': 'Raw Materials Config',
  '/materials/config': 'Packing Materials Config',
  '/finished-goods/config': 'Finished Goods Config',
  '/purchasing': 'Raise/Approve PO',
  '/quality/lab-orders': 'Lab Test Orders',
  '/quality': 'Quality',
  '/quality/specs': 'Quality Specs',
  '/reports/sku-profit': 'Profit Contribution',
  '/admin': 'Admin',
}

// Named hosts get their real name so the button reads "Open in Canva"; anything else falls back to
// its bare domain, which is still more use than a generic "open link".
const HOSTS: Record<string, string> = {
  'canva.com': 'Canva',
  'figma.com': 'Figma',
  'adobe.com': 'Adobe',
  'express.adobe.com': 'Adobe Express',
  'drive.google.com': 'Google Drive',
  'docs.google.com': 'Google Docs',
  'dropbox.com': 'Dropbox',
}

/** Human label for a link — "Canva", "Lab Test Orders", or the bare domain. */
export function linkLabel(link: string): string {
  if (!isExternalLink(link)) return IN_APP[link.split('?')[0]] ?? 'the linked page'
  try {
    const host = new URL(link).hostname.replace(/^www\./, '')
    return HOSTS[host] ?? Object.entries(HOSTS).find(([h]) => host.endsWith(`.${h}`))?.[1] ?? host
  } catch { return 'the link' }
}
