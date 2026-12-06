import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const root = path.resolve(__dirname, '../../../..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

/**
 * What the order's Bokför dialog sends. The repo renders no components, so
 * the wiring is pinned in the source; the helpers themselves are tested in
 * lib/webshop-orders/__tests__/booking-lines.test.ts.
 *
 * The dialog's form always sends the series its picker shows, so the picker
 * opens on the store's series for the payment method (as the bulk sweep, the
 * day booking and the kontantfaktura use it) and the company's settings must
 * not move it back to the company's series for webshop orders.
 */
describe('OrderBookingDialog: the series and Kom ihåg konto', () => {
  const dialog = read('src/components/orders/OrderBookingDialog.tsx')
  const form = read('src/components/bookkeeping/JournalEntryForm.tsx')

  it("opens the form on the store's series for the order", () => {
    expect(dialog).toContain('const storeSeries = orderDialogVoucherSeries(order, storeSettings)')
    expect(dialog).toContain('initialVoucherSeries={storeSeries}')
  })

  it("keeps a caller's initial series when the company's settings load", () => {
    expect(form).toContain(
      'if (!embedded && !editEntryId && !initialVoucherSeries && !receiptSeriesAppliedRef.current) {',
    )
    // The receipts series falling away goes back to that series, not the type's.
    expect(form).toContain('if (initialVoucherSeries) setVoucherSeries(initialVoucherSeries)')
  })

  it("saves the account without dropping the method's series", () => {
    expect(dialog).toMatch(
      /rememberPaymentAccount\(\s*storeSettings\?\.payment_method_account_map,\s*order\.payment_method,\s*paymentAccount,\s*\)/,
    )
    expect(dialog).not.toContain("mode: 'book' as const, account: paymentAccount")
  })
})
