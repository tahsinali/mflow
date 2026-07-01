export interface Task {
  _id: string
  taskType: string
  roleRequired: string
  status: string
  sequence: number
  dueDate?: string // backward-scheduled stage due date (ISO); absent on legacy tasks
  fillMethod?: 'machine' | 'manual' // packer_fill_pouches only — drives fill-skill affinity
  fillMethodOverridden?: boolean // true once a packer switched the method mid-run
  rank?: number // server-computed load-time rank (skill affinity → urgency → sequence); lower = higher
  canReopen?: boolean // #2: false for a terminal completed task shown in Completed (no Reopen button)
  releasedAt?: string // set when an owner released this back to the pool — drives the "incomplete task" ribbon
  jobId: {
    _id: string; product: string; shortId?: string; grainVariety?: string; qty?: number; unit?: string; priority?: 'urgent' | 'normal' | 'low'
    clientName?: string; expiryDate?: string; deliveryDeadline?: string
    targetUnits?: number; packSizeGrams?: number; packForm?: string; batchCode?: string; mfgDate?: string
    packingDate?: string; shelfLifeDays?: number; mrp?: number  // batch-code label fields (WS-3)
    clientSku?: string
    poNumber?: string  // originating PO number, shown on cards to disambiguate jobs
    skuShortLabel?: string  // curated short name from ClientSkuMapping; preferred over `product` on cards
    skuMrp?: number  // #13: per-SKU master MRP, pre-fills the release-batch-code form
    milledTotalKg?: number
    packedUnits?: number; cartonCount?: number; packedTotalKg?: number
    parentJobId?: string  // #15: set on a backorder/makeup child spawned for a PO's unproduced remainder
    rushClamped?: boolean
    outsourced?: boolean
    productionMode?: 'in_house' | 'outsourced' | 'repack'
  } | null
  completionData: Record<string, unknown>
}

export interface TaskFormProps {
  task: Task
  onSubmit: (completionData: Record<string, unknown>) => void
  loading: boolean
  // For a consolidated run, the pooled "to do now" total (run.toNowKg) the form should measure
  // against, instead of the lead job's qty alone. Undefined for a normal single-job card.
  targetOverride?: number
}
