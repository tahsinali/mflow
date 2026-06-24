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
import LogChokerForm from './forms/LogChokerForm'
import TrialPSDForm from './forms/TrialPSDForm'
import MillPostCleanForm from './forms/MillPostCleanForm'
import SieveRunForm from './forms/SieveRunForm'
import MillingHostForm from './forms/MillingHostForm'
import ReleaseBatchCodeForm from './forms/ReleaseBatchCodeForm'
import BatchcodeForm from './forms/BatchcodeForm'
import ApplyLabelsForm from './forms/ApplyLabelsForm'
import FillForm from './forms/FillForm'
import SealForm from './forms/SealForm'
import BoxCartonForm from './forms/BoxCartonForm'
import MetalDetectionForm from './forms/MetalDetectionForm'
import QCGate2Form from './forms/QCGate2Form'
import ReceiveGoodsForm from './forms/ReceiveGoodsForm'
import IncomingGoodsCheckForm from './forms/IncomingGoodsCheckForm'

// taskType → in-progress form component. Tasks not listed fall back to a plain
// "Mark Done" button in TaskCard. The milling run is handled bespoke in TaskCard.
export const TASK_FORMS: Record<string, ComponentType<TaskFormProps>> = {
  miller_milling: MillingHostForm,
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
  siever_log_choker: LogChokerForm,
  siever_sieve_run: SieveRunForm,
  inventory_receive_goods: ReceiveGoodsForm,
  qm_incoming_goods_check: IncomingGoodsCheckForm,
  qm_release_batch_code: ReleaseBatchCodeForm,
  packer_code_all_pouches: BatchcodeForm,
  packer_apply_labels: ApplyLabelsForm,
  packer_fill_pouches: FillForm,
  packer_seal_pouches: SealForm,
  qm_metal_detection: MetalDetectionForm,
  qm_qc_gate_2: QCGate2Form,
  packer_box_and_carton: BoxCartonForm,
  // dispatcher_dispatch removed (WS-2 #10): dispatch is the Challan action. Any legacy stray
  // dispatch task on a pre-WS-2 job falls back to a plain "Mark Done" button.
}
