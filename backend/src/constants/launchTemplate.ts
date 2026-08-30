import type { LaunchStage } from './launchStages'

// The default NPD checklist, SNAPSHOTTED onto each launch at creation and freely editable per launch
// thereafter — the same idiom as ComplianceSchedule.checklist. Editing this constant never rewrites
// a launch already in flight.
//
// A code constant, NOT a model. An editable template means a second CRUD surface, an admin page and
// a snapshot-versus-live problem, all to serve a list that changes twice a year. Promoting it to a
// model later is cheap.
export interface LaunchTemplateItem {
  key: string                 // stable slug, unique within the launch
  stage: LaunchStage
  title: string
  /** Page where this work actually happens. Stored UNRESOLVED — see resolveItemLink(). */
  link?: string
}

// Drill-down targets are the canonical paths in App.tsx (`/config` and `/sku-catalog` are
// redirects, so they are not used here). v1 links to the PAGE: no template link carries a
// `:clientSku` / `:grainVariety` token because no target page reads a focus parameter yet —
// teaching them to is a change to those pages, not to this module (phase 2). The token machinery
// in resolveItemLink() exists for ad-hoc items and for that phase-2 flip.
//
// Concept items, "Artwork approved" and "Sample sent & buyer approval" have no MFlow page and stay
// unlinked. "Config rows created" is unlinked too — the go-live check emits its own per-row links.
export const LAUNCH_TEMPLATE: LaunchTemplateItem[] = [
  { key: 'target_channel',       stage: 'concept',     title: 'Target channel & client agreed' },
  { key: 'price_point',          stage: 'concept',     title: 'Rough price point / margin target' },

  { key: 'bench_trial',          stage: 'formulation', title: 'Bench trial done' },
  { key: 'recipe_fixed',         stage: 'formulation', title: 'Recipe fixed',                    link: '/intermediate-goods/config' },

  { key: 'vendor_landed_cost',   stage: 'sourcing',    title: 'Vendor + landed cost confirmed',  link: '/raw-materials/config' },
  { key: 'input_samples',        stage: 'sourcing',    title: 'Input samples received',          link: '/purchasing' },

  { key: 'bom_cost',             stage: 'costing',     title: 'BOM cost built',                  link: '/materials/config' },
  { key: 'margin_approved',      stage: 'costing',     title: 'Margin approved',                 link: '/reports/sku-profit' },

  { key: 'pack_size_form',       stage: 'packaging',   title: 'Pack size & form decided',        link: '/finished-goods/config' },
  { key: 'artwork_approved',     stage: 'packaging',   title: 'Artwork approved (FSSAI declarations included)' },
  { key: 'pack_moq_ordered',     stage: 'packaging',   title: 'Pouch/label MOQ ordered',         link: '/purchasing' },

  { key: 'nutrition_panel',      stage: 'compliance',  title: 'Nutrition panel',                 link: '/quality/lab-orders' },
  { key: 'shelf_life_study',     stage: 'compliance',  title: 'Shelf-life study',                link: '/quality/lab-orders' },

  { key: 'buyer_approval',       stage: 'listing',     title: 'Sample sent & buyer approval' },
  { key: 'client_sku_issued',    stage: 'listing',     title: 'Client SKU code issued',          link: '/finished-goods/config' },

  { key: 'pilot_batch',          stage: 'pilot',       title: 'Pilot batch produced & QC passed', link: '/quality' },

  // Only the four that happen on EVERY launch are seeded. Influencer tie-ups, recurring message
  // series, per-channel reels and banners are added per launch with "+ Add task" — seeding the full
  // marketing menu would hand every new launch a column of items to mark n/a, which is busywork on
  // every launch to describe the exception. Note 'intro offer DECIDED': the decision always happens
  // even when the answer is no, so it is a real checkbox; "run a coupon" would not be.
  { key: 'launch_creatives',     stage: 'marketing',   title: 'Launch creatives (reel, banner, carousel)' },
  { key: 'whatsapp_announcement',stage: 'marketing',   title: 'Launch announcement — WhatsApp' },
  { key: 'email_push_announcement', stage: 'marketing', title: 'Launch announcement — email + push' },
  { key: 'intro_offer',          stage: 'marketing',   title: 'Intro offer / coupon decided' },

  { key: 'config_rows_created',  stage: 'live',        title: 'Config rows created + first commercial dispatch' },
]
