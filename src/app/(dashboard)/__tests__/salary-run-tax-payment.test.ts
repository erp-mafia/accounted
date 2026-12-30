/**
 * The salary run's tax panel holds the dialog that signs its payment. The
 * page reads the run again whenever the tab comes back into view, which is
 * where a person returns from the BankID app: a placeholder in the panel's
 * place then took the open signing with it.
 * Components are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the source.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const page = fs.readFileSync(path.resolve(__dirname, '../salary/runs/[id]/page.tsx'), 'utf8')
const panel = fs.readFileSync(path.resolve(__dirname, '../../../components/salary/TaxPaymentPanel.tsx'), 'utf8')

describe('the tax payment on a salary run', () => {
  it('keeps the panel, and a signing open in it, while the same period is read again', () => {
    expect(page).toContain('if (taxPeriodShown.current !== period) setTaxPaymentLoading(true)')
    expect(page.match(/setTaxPaymentLoading\(true\)/g)).toHaveLength(1)
    // An answer without a declaration is no period to keep: the next read shows that it reads.
    expect(page).toContain('taxPeriodShown.current = tx?.data ? period : null')
  })

  it('hands the panel the payment that waits, and lets it lead only when the step bar does not', () => {
    expect(page).toContain('waitingPayment={taxPayment?.waiting_payment ?? null}')
    expect(page).toContain('leads={!primaryAction}')
  })

  it('signs the waiting payment, and offers to make one only without it', () => {
    expect(panel).toContain("{way === 'sign' && waitingPayment && (")
    expect(panel).toContain("{way === 'bank' && agiPeriod && (")
    expect(panel).toContain('orderIds: [waitingPayment.payment_order_id]')
    // Fetched once: the button is told, and reads nothing itself.
    expect(panel).toMatch(/<PayDeclarationViaBankButton\s+available\n/)
  })
})
