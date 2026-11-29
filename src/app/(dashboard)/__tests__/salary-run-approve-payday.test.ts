/**
 * Godkänn on or after a salary run's payment date approved a payout that could
 * not leave the bank that day, with nothing asking first. Godkänn now asks
 * (the rule: needsPassedPayoutConfirm in lib/salary/payout-date.ts), proposes
 * the next banking day and lets the person keep the date or move it. The date
 * decides the AGI month, so it never moves without that choice.
 * Components are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the source and the copy on the message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const page = fs.readFileSync(path.resolve(__dirname, '../salary/runs/[id]/page.tsx'), 'utf8')
const dialog = fs.readFileSync(
  path.resolve(__dirname, '../../../components/salary/run/ApprovePaydayDialog.tsx'),
  'utf8',
)

describe('salary run Godkänn asks first when the payment date is today or has passed', () => {
  it('the step bar action goes through handleApprove, never straight to doApprove', () => {
    expect(page).toMatch(/key: 'approve', label: t\('action_approve'\), onClick: handleApprove \}/)
    expect(page).not.toMatch(/key: 'approve', label: t\('action_approve'\), onClick: \(\) => doApprove\(false\)/)
  })

  it('asks before it approves, and approves straight on otherwise', () => {
    const body = page.slice(page.indexOf('function handleApprove()'))
    const askAt = body.indexOf('if (needsPassedPayoutConfirm(run.payment_date, noPayout))')
    const promptAt = body.indexOf('setPaydayPrompt({ today, suggested: suggestedPayoutDate(today) })')
    const returnAt = body.indexOf('return', promptAt)
    const approveAt = body.indexOf('void doApprove(false)')
    expect(askAt).toBeGreaterThan(-1)
    expect(promptAt).toBeGreaterThan(askAt)
    expect(returnAt).toBeGreaterThan(promptAt)
    expect(approveAt).toBeGreaterThan(returnAt)
  })

  it('moving the date walks the run back to draft, sets the date, recalculates and returns it to review', () => {
    const start = page.indexOf('async function moveDateBeforeApproval(date: string)')
    const body = page.slice(start, page.indexOf('async function handleMarkPaid()'))
    const revertAt = body.indexOf("post('revert')")
    const patchAt = body.indexOf('body: JSON.stringify({ payment_date: date })')
    const calculateAt = body.indexOf("post('calculate')")
    const reviewAt = body.indexOf("post('review')")
    expect(start).toBeGreaterThan(-1)
    expect(revertAt).toBeGreaterThan(-1)
    expect(patchAt).toBeGreaterThan(revertAt)
    expect(calculateAt).toBeGreaterThan(patchAt)
    expect(reviewAt).toBeGreaterThan(calculateAt)
    // The new figures are approved by the person, never by the walk.
    expect(body).not.toContain('approve')
  })

  it('keeping the date approves the run as it is', () => {
    expect(page).toMatch(/onKeep=\{\(\) => \{\s*setPaydayPrompt\(null\)\s*void doApprove\(false\)\s*\}\}/)
  })

  it('the dialog moves the date only from its button, to a date after today', () => {
    expect(dialog.match(/onMove\(/g)).toHaveLength(1)
    expect(dialog).toMatch(/<Button onClick=\{\(\) => onMove\(date\)\} disabled=\{!canMove\}/)
    expect(dialog).toMatch(/const canMove = isSaneDateString\(date\) && isPaymentDateAhead\(date, today\)/)
    expect(dialog).toMatch(/useState\(suggestedDate\)/)
  })
})

describe('Godkänn payment-date question copy', () => {
  const keys = [
    'approve_payday_title_today',
    'approve_payday_title_passed',
    'approve_payday_body_today',
    'approve_payday_body_passed',
    'approve_payday_new_date',
    'approve_payday_suggested_hint',
    'approve_payday_agi_month_moves',
    'approve_payday_consequence',
    'approve_payday_keep',
    'approve_payday_move',
    'toast_payday_moved',
    'toast_payday_moved_hint',
  ] as const

  it.each([
    ['sv', sv.salary_run],
    ['en', en.salary_run],
  ] as const)('%s has every string, with the dates and the months', (_locale, messages) => {
    for (const key of keys) expect(typeof messages[key]).toBe('string')
    expect(messages.approve_payday_body_today).toContain('{date}')
    expect(messages.approve_payday_body_passed).toContain('{date}')
    expect(messages.approve_payday_keep).toContain('{date}')
    expect(messages.toast_payday_moved).toContain('{date}')
    expect(messages.approve_payday_agi_month_moves).toContain('{from}')
    expect(messages.approve_payday_agi_month_moves).toContain('{to}')
    for (const key of keys) expect(messages[key]).not.toMatch(/[–—]/)
  })
})
