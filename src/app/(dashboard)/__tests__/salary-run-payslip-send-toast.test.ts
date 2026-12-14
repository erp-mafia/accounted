/**
 * Skicka lönebesked showed "Lönebesked skickade" and then one toast per
 * failure. The toaster shows one toast at a time (use-toast TOAST_LIMIT), so
 * with failures only the last one stayed on screen, and with none sent and
 * no failures the summary said sent. The send now ends in one toast from
 * payslipSendSummary (lib/salary/payslips/send-summary.ts, tested there).
 * Components are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the source.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const page = fs.readFileSync(path.resolve(__dirname, '../salary/runs/[id]/page.tsx'), 'utf8')

describe('salary run payslip send toast', () => {
  const start = page.indexOf('async function handleSendPayslips(')
  const body = page.slice(start, page.indexOf('} else {', start))

  it('titles, details and colours one toast from the route answer, reasons under the counts', () => {
    expect(start).toBeGreaterThan(-1)
    expect(body).toContain('const summary = payslipSendSummary(data)')
    expect(body).toContain('title: t(summary.title)')
    expect(body).toContain('const detail = t(summary.detail, summary.values)')
    expect(body).toContain('calculationWarningsDescription([detail, ...summary.reasons])')
    expect(body).toContain("variant: summary.destructive ? 'destructive' : undefined")
  })

  it('shows exactly one toast, never one per failure and never titled as sent on its own', () => {
    expect(body.match(/toast\(\{/g)).toHaveLength(1)
    expect(body).not.toContain("t('toast_payslips_sent')")
  })
})
