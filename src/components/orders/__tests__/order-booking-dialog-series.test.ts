import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const root = path.resolve(__dirname, '../../../..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

/**
 * What the order's Bokför dialog sends. The repo renders no components, so
 * the wiring is pinned in the source; the helpers themselves are tested in
 * lib/webshop-orders/__tests__ (booking-lines, payment-method-map).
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

  it('says that the method is not booked here on a line of its own, never instead of a VAT line', () => {
    expect(dialog).toMatch(
      /\{resolved\.notBookedHere && \(\s*<p className="attn text-xs">\s*\{t\(isRefund \? 'not_booked_here_refund_hint' : 'not_booked_here_hint'\)\}/,
    )
  })

  it('does not advise Skapa faktura for an order that cannot become an invoice', () => {
    expect(dialog).toContain('if (resolved.invoiceMode && !isRefund && !orderVatAbroad(order, storeSettings)) {')
  })

  it("saves the account through the helper that reads the store's settings first", () => {
    expect(dialog).toContain('await saveRememberedPaymentAccount(order, paymentAccount)')
    expect(dialog).not.toContain('payment_method_account_map')
  })
})

describe('OrderBookingDialog: which order its lines were made from', () => {
  it('sends the fingerprint of the order it shows, never of one read again', () => {
    const dialog = read('src/components/orders/OrderBookingDialog.tsx')
    expect(dialog).toContain('useMemo(() => ({ order_fingerprint: derivationFingerprint(order) }), [order])')
    expect(dialog).toContain('extraBody={madeFrom}')
  })
})

describe('BulkOrderBookingDialog: a payment method the store does not book here', () => {
  const bulk = read('src/components/orders/BulkOrderBookingDialog.tsx')

  it('is the first reason looked at, and the orders are listed under it', () => {
    expect(bulk).toMatch(/if \(payment\.notBookedHere\) notBookedHere\.push\(order\)\s*else if \(order\.vat_breakdown/)
    expect(bulk).toMatch(/t\('bulk_skipped_not_booked_here', \{\s*numbers: skippedNotBookedHere/)
  })

  it('does not say to book them individually without asking whether the sale is booked', () => {
    expect(bulk).toContain(
      "t(skippedNotBookedHere.length > 0 ? 'bulk_none_bookable_unless_booked' : 'bulk_none_bookable')",
    )
  })
})
