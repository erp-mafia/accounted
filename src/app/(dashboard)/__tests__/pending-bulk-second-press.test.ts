/**
 * /pending, approving a selection: the bulk bar's Godkänn opened a dialog in
 * the middle of the window, where routine high-risk proposals (crm#1489)
 * counted only once a checkbox was ticked, so the dialog read "Godkänn 0" and
 * its button sat in another corner. A proposal left undone opened a second
 * dialog. Now the button is pressed twice where it is: the first press arms
 * it and opens what the approval does beside it (AnchoredPanel), the second
 * press, or Enter, approves, and that press is the one acknowledgment. What
 * the run leaves undone says why on its own row.
 * Components are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the page source and the copy on the message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const page = fs.readFileSync(path.resolve(__dirname, '../pending/page.tsx'), 'utf8')
const pressBulk = page.slice(page.indexOf('function pressBulkApprove('), page.indexOf('const pressBulkRef'))
const bulkCommit = page.slice(page.indexOf('async function handleBulkCommit('), page.indexOf('function closeRefusedRow('))

describe('/pending bulk approval', () => {
  it('approves on a second press of the same button, held while its summary is read, never through a dialog', () => {
    expect(pressBulk).toContain('pressSecond(armed, Date.now(), SECOND_PRESS_HELD)')
    // The first press only arms and opens the summary.
    expect(pressBulk).toMatch(/if \(!next\.approve\) \{\s*setBulkPanel\(\{ kind: 'approve'/)
    expect(page).not.toContain('showBulkDialog')
    expect(page).not.toContain('groupAcknowledged')
    // The bar's and the top bar's Godkänn both go through it.
    expect(page).toContain("onClick={() => pressBulkApprove('bar')}")
    expect(page).toContain("pressBulkApprove('top')")
  })

  it('sends every routine high-risk group of the proposals with the press that approves them', () => {
    const approveAt = pressBulk.indexOf('setBulkPanel(null)')
    expect(approveAt).toBeGreaterThan(-1)
    const approve = pressBulk.slice(approveAt)
    expect(approve).toContain('ops.map(sharedAcknowledgmentGroup)')
    expect(approve).toContain('void handleBulkCommit(ids, groups)')
  })

  it('closes the panel when the proposals it was opened for change, so a press never approves what it did not show', () => {
    expect(page).toContain('const livePanel = bulkPanel && bulkPanel.key === bulkKeyOf(bulkPanel.from) ? bulkPanel : null')
    expect(page).toContain('if (bulkPanel && !livePanel) setBulkPanel(null)')
  })

  it('says why a proposal the run left undone still waits on its own row, not in a dialog', () => {
    expect(bulkCommit).toContain('recordFailures(')
    expect(bulkCommit).not.toContain('setBulkOutcome')
    expect(page).not.toContain('bulk_outcome_title')
    expect(bulkCommit).toContain("t('bulk_undone_on_rows')")
  })

  it('has the words of the second press and the outcome in both languages', () => {
    for (const key of ['approve_count_confirm', 'bulk_keys_cancel', 'bulk_done_title', 'bulk_partial_title', 'bulk_undone_on_rows']) {
      expect((sv.pending as Record<string, string>)[key], key).toBeTruthy()
      expect((en.pending as Record<string, string>)[key], key).toBeTruthy()
    }
  })
})
