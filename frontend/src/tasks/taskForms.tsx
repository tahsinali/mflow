import type { ComponentType } from 'react'
import type { TaskFormProps } from './types'
import MillSetupForm from './MillSetupForm'

// taskType → in-progress form component. Tasks not listed fall back to a plain
// "Mark Done" button in TaskCard. The milling run is handled bespoke in TaskCard.
export const TASK_FORMS: Record<string, ComponentType<TaskFormProps>> = {
  miller_mill_setup: MillSetupForm,
  // QM + siever forms added in Sessions 3 & 4
}
