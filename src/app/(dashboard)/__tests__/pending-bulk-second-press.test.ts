/**
 * /pending, approving a selection: the bulk bar's Godkänn opened a dialog in
 * the middle of the window, where routine high-risk proposals (crm#1489)
 * counted only once a checkbox was ticked, so the dialog read "Godkänn 0" and
 * its button sat in another corner. A proposal left undone opened a second
 * dialog. Now the button is pressed twice where it is: the first press arms
 * it and opens what the approval does beside it (AnchoredPanel), the second
 * press, or Enter, approves, and that press is the one acknowledgment. What
 * the run leaves undone says why on its own row.
 *
 * The flow lives in components/pending-operations/bulk/ (use-bulk-approval.tsx,
 * BulkApproveBar.tsx, bulk-model.ts), shared by /pending and the
 * Inkorg's Godkänn group, so both approve several proposals the same way.
 * Components are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the sources and the copy on the message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const src = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8')
const page = src('app/(dashboard)/pending/page.tsx')
const hook = src('components/pending-operations/bulk/use-bulk-approval.tsx')
const controls = src('components/pending-operations/bulk/BulkApproveBar.tsx')
const model = src('components/pending-operations/bulk/bulk-model.ts')
const inbox = src('components/decision-inbox/DecisionInbox.tsx')
const press = hook.slice(hook.indexOf('function press('), hook.indexOf('const pressRef'))
const commit = hook.slice(hook.indexOf('async function commit('), hook.indexOf('function press('))

describe('/pending bulk approval', () => {
  it('approves on a second press of the same button, held while its summary is read, never through a dialog', () => {
    expect(press).toContain('pressSecond(armed, Date.now(), SECOND_PRESS_HELD)')
    // The first press only arms and opens the summary.
    expect(press).toMatch(/if \(!next\.approve\) \{\s*setPanel\(\{ kind: 'approve'/)
    for (const source of [page, hook, controls]) {
      expect(source).not.toContain('showBulkDialog')
      expect(source).not.toContain('groupAcknowledged')
    }
    // The bar's and the top bar's Godkänn both go through it.
    expect(controls).toContain("onClick={() => bulk.press('bar')}")
    expect(page).toContain("onPress={() => bulk.press('top')}")
    expect(page).toContain('onPress={bulk.pressFromList}')
  })

  it('sends every routine high-risk group of the proposals with the press that approves them', () => {
    const approveAt = press.indexOf('setPanel(null)')
    expect(approveAt).toBeGreaterThan(-1)
    const approve = press.slice(approveAt)
    expect(approve).toContain('void commit(bulkCommitOrder(chosen), acknowledgedGroupsOf(chosen))')
    expect(model).toContain('ops.map(sharedAcknowledgmentGroup)')
  })

  it('closes the panel when the proposals it was opened for change, so a press never approves what it did not show', () => {
    expect(hook).toContain('const livePanel = panel && panel.key === keyOf(panel.from) ? panel : null')
    expect(hook).toContain('if (panel && !livePanel) setPanel(null)')
  })

  it('says why a proposal the run left undone still waits on its own row, not in a dialog', () => {
    expect(commit).toContain('onUndone(outcome.failures)')
    expect(page).toContain('onUndone: (failures) => setApprovalResults((prev) => recordFailures(prev, failures))')
    for (const source of [page, hook]) {
      expect(source).not.toContain('setBulkOutcome')
      expect(source).not.toContain('bulk_outcome_title')
    }
    expect(model).toContain("t('bulk_undone_on_rows')")
  })

  it('is the same flow under Godkänn in the Inkorg: the shared hook, its bar and its approve-all panel', () => {
    expect(page).toContain('useBulkApproval({')
    expect(inbox).toContain('useBulkApproval({')
    expect(inbox).toContain('<BulkApproveBar bulk={bulk}')
    expect(inbox).toContain('<BulkApproveAllPanel bulk={bulk} />')
    // What the Inkorg's run leaves undone is said under the proposal's row too.
    expect(inbox).toContain('recordFailures(previous, failures)')
  })

  it('has the words of the second press and the outcome in both languages', () => {
    for (const key of ['approve_count_confirm', 'bulk_keys_cancel', 'bulk_done_title', 'bulk_partial_title', 'bulk_undone_on_rows'] as const) {
      expect(sv.pending[key], key).toBeTruthy()
      expect(en.pending[key], key).toBeTruthy()
    }
  })
})
