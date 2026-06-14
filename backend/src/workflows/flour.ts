export interface TaskTemplate {
  taskType: string
  roleRequired: string
  sequence: number
  dependsOn: string[]
  displayName: string
}

export const flourWorkflow: TaskTemplate[] = [
  // Grain receipt
  { taskType: 'inv_receive_grain', roleRequired: 'inventory_manager', sequence: 1, dependsOn: [], displayName: 'Receive Grain Delivery' },
  // Grain inspection
  { taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, dependsOn: ['inv_receive_grain'], displayName: 'Grain Inspection' },
  // Milling
  { taskType: 'miller_mill_setup', roleRequired: 'miller', sequence: 3, dependsOn: ['qm_grain_inspection'], displayName: 'Mill Setup' },
  { taskType: 'miller_clean_mill_pre_run', roleRequired: 'miller', sequence: 4, dependsOn: ['miller_mill_setup'], displayName: 'Pre-Run Mill Clean' },
  { taskType: 'miller_trial_run', roleRequired: 'miller', sequence: 5, dependsOn: ['miller_clean_mill_pre_run'], displayName: 'Trial Run (2kg)' },
  { taskType: 'qm_trial_psd_check', roleRequired: 'quality_manager', sequence: 6, dependsOn: ['miller_trial_run'], displayName: 'Trial PSD Check' },
  { taskType: 'miller_log_hopper_input', roleRequired: 'miller', sequence: 7, dependsOn: ['qm_trial_psd_check'], displayName: 'Log Hopper Input' },
  { taskType: 'miller_full_milling_run', roleRequired: 'miller', sequence: 8, dependsOn: ['miller_log_hopper_input'], displayName: 'Full Milling Run' },
  { taskType: 'miller_clean_mill_post_run', roleRequired: 'miller', sequence: 9, dependsOn: ['miller_full_milling_run'], displayName: 'Post-Run Mill Clean' },
  // Sieving
  // Depends on the milling run (not the miller's post-run clean) so sieving can
  // start as soon as flour is available, in parallel with mill cleanup.
  { taskType: 'siever_sieve_setup', roleRequired: 'siever', sequence: 10, dependsOn: ['miller_full_milling_run'], displayName: 'Sieve Setup' },
  { taskType: 'siever_confirm_mesh_fitted', roleRequired: 'siever', sequence: 11, dependsOn: ['siever_sieve_setup'], displayName: 'Confirm Mesh Fitted' },
  { taskType: 'siever_clean_sieve_pre_run', roleRequired: 'siever', sequence: 12, dependsOn: ['siever_confirm_mesh_fitted'], displayName: 'Pre-Run Sieve Clean' },
  { taskType: 'siever_sieve_run', roleRequired: 'siever', sequence: 13, dependsOn: ['siever_clean_sieve_pre_run'], displayName: 'Sieve Run' },
  // Labelling runs in parallel with the sieve run — drums are labelled as they fill.
  { taskType: 'siever_label_flour_drums', roleRequired: 'siever', sequence: 14, dependsOn: ['siever_clean_sieve_pre_run'], displayName: 'Label Flour Drums' },
  // Choker log needs both the run finished (final choker amount) and drums counted.
  { taskType: 'siever_log_choker', roleRequired: 'siever', sequence: 15, dependsOn: ['siever_sieve_run', 'siever_label_flour_drums'], displayName: 'Log Choker Output' },
  { taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager', sequence: 16, dependsOn: ['siever_log_choker'], displayName: 'Flour Moisture Test' },
  { taskType: 'siever_clean_sieve_post_run', roleRequired: 'siever', sequence: 17, dependsOn: ['qm_flour_moisture_test'], displayName: 'Post-Run Sieve Clean' },
  // QC Gate 1
  // QC Gate 1 depends on the quality inputs (moisture), not the siever's housekeeping
  // clean — so the gate and the post-run sieve clean run in parallel.
  { taskType: 'qm_qc_gate_1', roleRequired: 'quality_manager', sequence: 18, dependsOn: ['qm_flour_moisture_test'], displayName: 'QC Gate 1' },
  // Batch coding + packing
  { taskType: 'packer_print_sample_pouches', roleRequired: 'packer', sequence: 19, dependsOn: ['qm_qc_gate_1'], displayName: 'Print Sample Pouches' },
  { taskType: 'packer_upload_sample_photo', roleRequired: 'packer', sequence: 20, dependsOn: ['packer_print_sample_pouches'], displayName: 'Upload Pouch Photo' },
  { taskType: 'qm_review_batch_code_photo', roleRequired: 'quality_manager', sequence: 21, dependsOn: ['packer_upload_sample_photo'], displayName: 'Review Batch Code Photo' },
  { taskType: 'packer_code_all_pouches', roleRequired: 'packer', sequence: 22, dependsOn: ['qm_review_batch_code_photo'], displayName: 'Code All Pouches' },
  { taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, dependsOn: ['packer_code_all_pouches'], displayName: 'Fill Pouches' },
  { taskType: 'packer_seal_pouches', roleRequired: 'packer', sequence: 24, dependsOn: ['packer_fill_pouches'], displayName: 'Seal Pouches' },
  { taskType: 'qm_metal_detection', roleRequired: 'quality_manager', sequence: 25, dependsOn: ['packer_seal_pouches'], displayName: 'Metal Detection' },
  { taskType: 'qm_qc_gate_2', roleRequired: 'quality_manager', sequence: 26, dependsOn: ['qm_metal_detection'], displayName: 'QC Gate 2' },
  { taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 27, dependsOn: ['qm_qc_gate_2'], displayName: 'Box & Carton' },
  // Dispatch
  { taskType: 'dispatcher_dispatch', roleRequired: 'dispatcher', sequence: 28, dependsOn: ['packer_box_and_carton'], displayName: 'Dispatch' },
]
