export interface Task {
  _id: string
  taskType: string
  roleRequired: string
  status: string
  sequence: number
  jobId: {
    _id: string; product: string; grainVariety?: string; qty?: number; unit?: string
    clientName?: string; expiryDate?: string; deliveryDeadline?: string
    targetUnits?: number; packSizeGrams?: number; packForm?: string; batchCode?: string; mfgDate?: string
    milledTotalKg?: number
    packedUnits?: number; cartonCount?: number; packedTotalKg?: number
  } | null
  completionData: Record<string, unknown>
}

export interface TaskFormProps {
  task: Task
  onSubmit: (completionData: Record<string, unknown>) => void
  loading: boolean
}
