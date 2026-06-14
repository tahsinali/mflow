import type { ComponentType } from 'react'
import type { TaskFormProps } from './types'
import MillSetupForm from './MillSetupForm'
import LogHopperForm from './forms/LogHopperForm'
import GrainInspectionForm from './forms/GrainInspectionForm'
import MoistureForm from './forms/MoistureForm'
import QCGate1Form from './forms/QCGate1Form'
import SieveSetupForm from './forms/SieveSetupForm'
import ConfirmMeshForm from './forms/ConfirmMeshForm'
import CleaningChecklistForm from './forms/CleaningChecklistForm'
import LabelDrumsForm from './forms/LabelDrumsForm'
import LogChokerForm from './forms/LogChokerForm'
import TrialPSDForm from './forms/TrialPSDForm'
import MillPostCleanForm from './forms/MillPostCleanForm'
import SieveRunForm from './forms/SieveRunForm'

// taskType → in-progress form component. Tasks not listed fall back to a plain
// "Mark Done" button in TaskCard. The milling run is handled bespoke in TaskCard.
export const TASK_FORMS: Record<string, ComponentType<TaskFormProps>> = {
  miller_mill_setup: MillSetupForm,
  miller_log_hopper_input: LogHopperForm,
  miller_clean_mill_post_run: MillPostCleanForm,
  qm_grain_inspection: GrainInspectionForm,
  qm_trial_psd_check: TrialPSDForm,
  qm_flour_moisture_test: MoistureForm,
  qm_qc_gate_1: QCGate1Form,
  siever_sieve_setup: SieveSetupForm,
  siever_confirm_mesh_fitted: ConfirmMeshForm,
  siever_clean_sieve_pre_run: CleaningChecklistForm,
  siever_clean_sieve_post_run: CleaningChecklistForm,
  siever_label_flour_drums: LabelDrumsForm,
  siever_log_choker: LogChokerForm,
  siever_sieve_run: SieveRunForm,
}
