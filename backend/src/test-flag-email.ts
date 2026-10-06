import { test, expect } from 'vitest'
import { rolesForCriticalAlert, criticalAlertContent, CRITICAL_ALERT_ROLES } from './services/flagEmail'

test('the nine paging alerts route to the agreed roles', () => {
  expect(rolesForCriticalAlert('help_request', 'critical')).toEqual(['supervisor', 'plant_manager', 'ops_manager'])
  expect(rolesForCriticalAlert('compliance_incident', 'critical')).toEqual(['quality_manager', 'plant_manager', 'ops_manager'])
  expect(rolesForCriticalAlert('qc_hold', 'critical')).toEqual(['quality_manager', 'plant_manager', 'ops_manager'])
  expect(rolesForCriticalAlert('fg_dispatch_no_stock', 'critical')).toEqual(['plant_manager', 'ops_manager', 'supervisor'])
  expect(rolesForCriticalAlert('rush_po', 'critical')).toEqual(['plant_manager', 'ops_manager', 'supervisor'])
  expect(rolesForCriticalAlert('production_shortfall', 'critical')).toEqual(['plant_manager', 'ops_manager', 'supervisor'])
  expect(rolesForCriticalAlert('milling_variance', 'critical')).toEqual(['plant_manager', 'ops_manager'])
  // Credit notes: only once critical (GSTR-1 due date passed / inside 14 days of the 30-Nov deadline).
  expect(rolesForCriticalAlert('credit_note_unexported', 'critical')).toEqual(['plant_manager', 'ops_manager', 'accountant'])
  expect(rolesForCriticalAlert('credit_note_deadline', 'critical')).toEqual(['plant_manager', 'ops_manager', 'accountant'])
  expect(rolesForCriticalAlert('credit_note_unexported', 'warning')).toBeNull()
  expect(Object.keys(CRITICAL_ALERT_ROLES).length).toBe(9)
})

test('production_shortfall only pages on the critical (zero-output) variant, not the partial warning', () => {
  expect(rolesForCriticalAlert('production_shortfall', 'warning')).toBeNull()
})

test('non-paging flags never email — including other critical-severity types', () => {
  // compliance_repeat_fail is critical but is a digest candidate, not a page.
  expect(rolesForCriticalAlert('compliance_repeat_fail', 'critical')).toBeNull()
  // grain_inspection_pending already emails via its own sweep — must not double-send here.
  expect(rolesForCriticalAlert('grain_inspection_pending', 'critical')).toBeNull()
  // ordinary warnings/info stay board-only.
  expect(rolesForCriticalAlert('low_stock', 'warning')).toBeNull()
  expect(rolesForCriticalAlert('qc_hold', 'warning')).toBeNull()
  expect(rolesForCriticalAlert('qc_hold', undefined)).toBeNull()
})

test('content builder frames the label in the subject and carries the flag message + board link', () => {
  const { subject, html, text } = criticalAlertContent('qc_hold', 'Job SH-24 failed moisture gate', 'MillStory Bangalore')
  expect(subject).toBe('⚠ QC hold — job quarantined · MillStory Bangalore')
  expect(html).toContain('Job SH-24 failed moisture gate')
  expect(html).toContain('/flags')
  expect(text).toContain('Job SH-24 failed moisture gate')
})

test('content escapes HTML in the flag message', () => {
  const { html } = criticalAlertContent('help_request', 'Ravi <script> needs help & fast', 'Org')
  expect(html).toContain('Ravi &lt;script&gt; needs help &amp; fast')
  expect(html).not.toContain('<script>')
})
