import { test, expect } from 'vitest'
import { rolesForCriticalAlert, criticalAlertContent, CRITICAL_ALERT_ROLES } from './services/flagEmail'

test('the twelve paging alerts route to the agreed roles', () => {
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
  // A client PO quoting a price we don't hold — money leaving on an invoice, so it pages the two
  // roles that can settle it.
  expect(rolesForCriticalAlert('sku_price_mismatch', 'critical')).toEqual(['plant_manager', 'ops_manager'])
  // Client PO revisions — the two cases applying the revision CANNOT fix by itself: the order moved
  // after goods shipped (an invoice now disagrees with the order), or after the old price was already
  // copied onto an FG lot / challan line. Both are money or shipped stock, so both page.
  expect(rolesForCriticalAlert('po_revision_blocked', 'critical')).toEqual(['plant_manager', 'ops_manager'])
  expect(rolesForCriticalAlert('po_revision_price_stale', 'critical')).toEqual(['plant_manager', 'ops_manager'])
  // The board-only revision signals must NOT page.
  expect(rolesForCriticalAlert('po_revised', 'info')).toBeNull()
  expect(rolesForCriticalAlert('po_revision_overproduced', 'warning')).toBeNull()
  expect(rolesForCriticalAlert('po_revision_unannounced', 'warning')).toBeNull()
  expect(rolesForCriticalAlert('po_revision_held', 'warning')).toBeNull()
  // The count is the guard: adding an alert that mails real people has to be a deliberate edit here,
  // not something that rides in unnoticed on an unrelated change.
  expect(Object.keys(CRITICAL_ALERT_ROLES).length).toBe(12)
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

// An alert with its own screen should open THAT screen. Landing on the generic alarms board, then
// having to navigate out of it, is the step people skip — which is how an alert stops being acted on.
test('the email links to the screen that fixes the alert, not always the alarms board', () => {
  const priced = criticalAlertContent('sku_price_mismatch', 'PO prices 4 SKUs differently', 'Org')
  expect(priced.html).toContain('/finished-goods/config')
  expect(priced.text).toContain('/finished-goods/config')
  expect(priced.html).not.toContain('>Open Live Alarms')

  // Everything without its own destination still goes to the board.
  const held = criticalAlertContent('qc_hold', 'Job SH-24 failed moisture gate', 'Org')
  expect(held.html).toContain('/flags')
  expect(held.html).toContain('Open Live Alarms')
})
