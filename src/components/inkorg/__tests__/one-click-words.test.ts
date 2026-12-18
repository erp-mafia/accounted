/**
 * The Inkorg's one click told a company that registers supplier invoices
 * first and books them in a separate Bokför step ("Registrera först, bokför
 * i ett separat steg", defer_invoice_booking) that "Registrera fakturan" had
 * booked the invoice: "Bokförs" while it was held for Ångra, then "Bokförd".
 * The convert door registers such an invoice with no verifikat, as the
 * setting says, so the words claimed a booking that never happened, and
 * nothing told the person to book it. The words now follow the booking
 * moment and the server's answer. Components are not rendered in this suite
 * (vitest runs in `node`), so the wiring is pinned on the component source.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { oneClickDoneWords, registersWithoutBooking } from '../one-click-words'

const REGISTER = {
  form: 'register' as const,
  seller: { country: 'SE', region: 'se' as const },
  invoice: {
    supplier_invoice_number: 'F-1001',
    invoice_date: '2026-11-20',
    due_date: '2026-12-20',
    currency: 'SEK',
    reverse_charge: false,
    items: [{ description: 'Molntjänst', amount: 1000, account_number: '5420', vat_rate: 0.25 }],
  },
}
const DEFERS = { accounting_method: 'accrual', defer_invoice_booking: true }
const BOOKS_AT_REGISTRATION = { accounting_method: 'accrual', defer_invoice_booking: false }

describe('registersWithoutBooking: the toast that holds one click', () => {
  it('is a registration only for a company that books in its own Bokför step', () => {
    expect(registersWithoutBooking(REGISTER, DEFERS)).toBe(true)
  })

  it('books at registration under faktureringsmetoden by default, and while the settings are still loading', () => {
    expect(registersWithoutBooking(REGISTER, BOOKS_AT_REGISTRATION)).toBe(false)
    expect(registersWithoutBooking(REGISTER, { accounting_method: 'accrual' })).toBe(false)
    expect(registersWithoutBooking(REGISTER, null)).toBe(false)
  })

  it('never for a form that posts its verifikat in the same click, whatever the company defers', () => {
    expect(registersWithoutBooking({ ...REGISTER, form: 'direct', invoice: null }, DEFERS)).toBe(false)
    expect(registersWithoutBooking({ ...REGISTER, form: 'register_and_settle' }, DEFERS)).toBe(false)
    expect(registersWithoutBooking({ ...REGISTER, form: null }, DEFERS)).toBe(false)
  })
})

describe('oneClickDoneWords: the toast that answers one click', () => {
  it('says registered, and how it gets booked, when the registration wrote no verifikat', () => {
    expect(oneClickDoneWords({ form: 'register', journal_entry_id: null, voucher: null, supplier_created: false })).toEqual({
      title: 'registered_done',
      voucher: '',
      description: 'registered_books_on_book_step',
    })
    expect(oneClickDoneWords({ form: 'register', journal_entry_id: null, voucher: null, supplier_created: true }).title).toBe(
      'registered_done_new_supplier',
    )
  })

  it('says booked, on its voucher, for a registration that posted its verifikat', () => {
    expect(oneClickDoneWords({ form: 'register', journal_entry_id: 'je-1', voucher: 'A72', supplier_created: true })).toEqual({
      title: 'booking_done_new_supplier',
      voucher: 'A72',
      description: null,
    })
  })

  it('keeps the booked words for the other forms, a voucher that could not be read included', () => {
    expect(oneClickDoneWords({ form: 'direct', journal_entry_id: 'je-2', voucher: 'A73', supplier_created: false }).title).toBe('booking_done')
    expect(oneClickDoneWords({ form: 'register_and_settle', journal_entry_id: 'je-3', voucher: null, supplier_created: false }).title).toBe(
      'booking_done_no_voucher',
    )
    expect(oneClickDoneWords({ form: 'direct', journal_entry_id: 'je-4', voucher: null, supplier_created: true }).title).toBe(
      'booking_done_no_voucher_new_supplier',
    )
  })
})

describe('the words, in both languages', () => {
  it('names the registration and the Bokför button on the invoice', () => {
    for (const messages of [sv, en]) {
      for (const key of ['registration_pending', 'registered_done', 'registered_done_new_supplier', 'registered_books_on_book_step'] as const) {
        expect(messages.inkorg[key]).toBeTruthy()
      }
    }
    expect(sv.inkorg.registration_pending).toBe('Registreras')
    expect(sv.inkorg.registered_done).toBe('Registrerad')
    expect(sv.inkorg.registered_done_new_supplier).toBe('Registrerad · ny leverantör')
    // The button it names is the one the invoice page shows.
    expect(sv.inkorg.registered_books_on_book_step).toContain(sv.supplier_invoice_detail.book_action)
    expect(en.inkorg.registered_books_on_book_step).toContain(en.supplier_invoice_detail.book_action)
  })
})

describe('the page says what one click did', () => {
  // The focus actions every page that opens items in focus shares (Inkommande, the decision inbox).
  const page = fs.readFileSync(path.resolve(__dirname, '../use-focus-actions.tsx'), 'utf8')
  const decision = fs.readFileSync(path.resolve(__dirname, '../FocusDecision.tsx'), 'utf8')

  it('words the answer from what the server wrote', () => {
    expect(page).toMatch(/oneClickDoneWords\(booked\)/)
    expect(page).not.toMatch(/'booking_done_no_voucher'/)
  })

  it('holds a registration that books nothing as one, never as a booking', () => {
    expect(decision).toMatch(/registersWithoutBooking\(bookingPlan\.plan, companySettings\)/)
    expect(page).toMatch(/registersOnly \? t\('registration_pending'\) : t\('booking_pending'\)/)
  })
})
