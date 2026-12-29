/**
 * The new supplier invoice form fills in the rate the server would store. For
 * an invoice dated a few days ahead that is the latest known one, so the form
 * asks for the same day (invoiceRateDay), not for the invoice date itself.
 * Components are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the source.
 */
import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

it('asks for the rate of the day the server reads', () => {
  const form = fs.readFileSync(path.resolve(__dirname, '../NewSupplierInvoiceForm.tsx'), 'utf8')
  const lookups = form.match(/\/api\/currency\/rate\?[\s\S]*?\n\s*const res/g) ?? []

  expect(lookups).toHaveLength(1)
  expect(lookups[0]).toContain('date=${invoiceRateDay({ invoice_date: watchedInvoiceDate })}')
})
