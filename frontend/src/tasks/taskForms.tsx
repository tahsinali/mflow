import type { ComponentType } from 'react'
import type { TaskFormProps } from './types'
import MillSetupForm from './MillSetupForm'
import GrainInspectionForm from './forms/GrainInspectionForm'
import MoistureForm from './forms/MoistureForm'
import QCGate1Form from './forms/QCGate1Form'

// taskType → in-progress form component. Tasks not listed fall back to a plain
// "Mark Done" button in TaskCard. The milling run is handled bespoke in TaskCard.
export const TASK_FORMS: Record<string, ComponentType<TaskFormProps>> = {
  miller_mill_setup: MillSetupForm,
  qm_grain_inspection: GrainInspectionForm,
  qm_flour_moisture_test: MoistureForm,
  qm_qc_gate_1: QCGate1Form,
  // Siever forms added in Session 5
}
