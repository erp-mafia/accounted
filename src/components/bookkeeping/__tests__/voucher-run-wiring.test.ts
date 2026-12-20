import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { asksForVoucherDate } from '../use-voucher-run'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const FORM = read('../JournalEntryForm.tsx')
const DIALOG = read('../NewJournalEntryDialog.tsx')
const SCREEN = read('../BookingScreen.tsx')
const PAGE = read('../../../app/(dashboard)/bookkeeping/page.tsx')
const RUN = read('../use-voucher-run.ts')

/**
 * A person registering a pile of underlag was thrown out to the list after
 * each verifikat and met today's date on every new one. The form now stays,
 * blank, on the date just used. The repo does not render components in tests,
 * so the wiring is pinned in the source; the date rule is tested in
 * lib/bookkeeping/__tests__/suggested-voucher-date.test.ts.
 */
describe('verifikat typed one after another', () => {
  it('shows a new form per verifikat, in the dialog and on the booking screen', () => {
    expect(DIALOG).toContain('`fresh-${round}`')
    expect(SCREEN).toContain('key={round}')
    expect(SCREEN).toContain('onCreated={next}')
    expect(SCREEN).not.toContain('<VoucherBooking onDone')
  })

  it('closes after a copied verifikat or a skattekonto row, and only then', () => {
    expect(DIALOG).toContain('const prefilled = !!copyPrefill || !!activeSkvPrefill')
    expect(DIALOG).toMatch(/if \(prefilled\) onOpenChange\(false\)\s+else next\(created\)/)
    const onCreated = /onCreated=\{\(\) => \{([\s\S]*?)\n {10}\}\}/.exec(PAGE.slice(PAGE.indexOf('<NewJournalEntryDialog')))
    expect(onCreated).not.toBeNull()
    expect(onCreated![1]).not.toContain('setShowNewEntry(false)')
  })

  it('suggests no date for a copied verifikat, a skattekonto row, a draft or a date handed to the form', () => {
    expect(DIALOG).toContain('suggestDate={!prefilled}')
    expect(FORM).toContain('suggest: suggestDate && !initialDate && !editEntryId')
  })

  it('hands on the date, the number and a picked series, and no number for a draft', () => {
    expect(FORM).toContain('onCreated?.({ entryDate, voucher: booked.voucher_number ? voucher : null, chosenSeries })')
    expect(FORM).toContain('onCreated?.({ entryDate, voucher: null, chosenSeries })')
    expect(FORM).toContain('const chosenSeries = pickedSeries ?? previousVoucher?.chosenSeries ?? null')
    expect(FORM).toContain('pickedSeries === null && !previousVoucher?.chosenSeries')
  })

  it('asks for a date while the form is blank and first, and after that only for a series the person picks', () => {
    const blank = { suggest: true, series: 'A', pickedSeries: null, started: false, hasPrevious: false }
    expect(asksForVoucherDate(blank)).toBe(true)
    // A receipt or a mall moves the series under rows already typed: the date stays.
    expect(asksForVoucherDate({ ...blank, started: true, series: 'R' })).toBe(false)
    expect(asksForVoucherDate({ ...blank, started: true, pickedSeries: 'B', series: 'M' })).toBe(false)
    expect(asksForVoucherDate({ ...blank, hasPrevious: true })).toBe(false)
    expect(asksForVoucherDate({ ...blank, started: true, hasPrevious: true, pickedSeries: 'B', series: 'B' })).toBe(true)
    expect(asksForVoucherDate({ ...blank, suggest: false, pickedSeries: 'A' })).toBe(false)
  })

  it('never moves a date the person set or is confirming', () => {
    expect(FORM).not.toMatch(/\bsetEntryDate\(/)
    expect(FORM).toContain('held: showReview || isSubmitting || isSavingDraft')
    expect(FORM).toContain('<div data-booking-figure="date" onInput={holdDate}>')
    expect(RUN).toContain('if (!body || settled.current || request.signal.aborted) return')
    // Only while it is confirmed: back from the review, a newly picked series gives its date.
    expect(RUN).toContain('const asks = ready && !held && asksForVoucherDate(')
    expect(RUN).not.toContain('if (held) settled.current = true')
  })

  it('clears the picked series and the letter shown together', () => {
    const clear = FORM.slice(FORM.indexOf('const handleClearAll = () => {'), FORM.indexOf('const handleOpenCreateAccount'))
    expect(clear).toMatch(/setPickedSeries\(null\)\s+if \(initialVoucherSeries\) setVoucherSeries\(initialVoucherSeries\)\s+else applySeriesForSourceType\(base\)/)
  })

  it('says which verifikat the date is taken from, in both languages', () => {
    expect(FORM).toContain("t('date_same_as', { voucher: dateSameAs })")
    for (const lang of ['sv', 'en']) {
      expect(JSON.parse(read(`../../../messages/${lang}.json`)).journal_form.date_same_as).toContain('{voucher}')
    }
  })
})
