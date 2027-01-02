import { describe, it, expect } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { SALARY_PAYMENT_FILE_FORMATS } from '../payment-format'

// The per-bank upload instructions the salary payment file panel shows
// (components/salary/PaymentFilePanel.tsx, salary_payments.steps_<format>_<bank>).
const BANKS = ['swedbank', 'seb', 'handelsbanken', 'nordea'] as const
const LOCALES = { sv: sv.salary_payments, en: en.salary_payments } as Record<string, Record<string, string>>

describe('salary payment file bank instructions', () => {
  it.each(Object.keys(LOCALES))('has a step text for every format and bank in %s', (locale) => {
    for (const format of SALARY_PAYMENT_FILE_FORMATS) {
      for (const bank of BANKS) {
        expect(LOCALES[locale][`steps_${format}_${bank}`]?.trim(), `steps_${format}_${bank}`).toBeTruthy()
      }
    }
  })

  // Bankgirot closed Löner and Leverantörsbetalningar on 4 December 2026, and
  // none of these banks reads the LB format itself any more (bankinfrastruktur.se,
  // "Tjänster och format - exempel på skillnader mellan bankerna"). An LB step
  // that described an upload would have the salaries not paid.
  it.each(BANKS)('sends nobody to upload an LB file at %s', (bank) => {
    expect(LOCALES.sv[`steps_bg_lb_${bank}`]).toMatch(/tar inte (längre )?emot/)
    expect(LOCALES.sv[`steps_bg_lb_${bank}`]).toMatch(/pain\.001/)
    expect(LOCALES.en[`steps_bg_lb_${bank}`]).toMatch(/does not accept|no longer accepts/)
    expect(LOCALES.en[`steps_bg_lb_${bank}`]).toMatch(/pain\.001/)
  })

  // crm#1391: without SEB's ISO service, SEB's internet bank takes only SEB's
  // own CSV template on upload. The SEB text sent customers without a file transfer agreement to
  // the Bankgirot LB file, which SEB refuses too, so they had no working path.
  describe('SEB', () => {
    it('never sends the customer to upload the LB file at SEB', () => {
      expect(sv.salary_payments.steps_pain001_seb).not.toMatch(/välj Bankgirot LB/i)
      expect(en.salary_payments.steps_pain001_seb).not.toMatch(/choose the Bankgirot LB/i)
      expect(sv.salary_payments.steps_bg_lb_seb).toMatch(/tar inte emot LB-filen/)
      expect(en.salary_payments.steps_bg_lb_seb).toMatch(/does not accept the LB file/)
    })

    it.each(['steps_bg_lb_seb', 'steps_pain001_seb'] as const)('%s names the path that works without an agreement', (key) => {
      expect(sv.salary_payments[key]).toMatch(/filkommunikationsavtal/)
      expect(sv.salary_payments[key]).toMatch(/banklistan/)
      expect(en.salary_payments[key]).toMatch(/file transfer agreement/)
      expect(en.salary_payments[key]).toMatch(/bank list/)
    })

    // The agreement by the name SEB sells it under (seb.se, Löner via fil:
    // "tjänsten Betalningar i ISO-format"), so the customer knows what to ask
    // SEB for; with it pain.001 is uploaded in SEB's internet bank.
    it.each(['steps_bg_lb_seb', 'steps_pain001_seb'] as const)("%s names SEB's service for pain.001", (key) => {
      expect(sv.salary_payments[key]).toMatch(/Betalningar i ISO-format/)
      expect(en.salary_payments[key]).toMatch(/Betalningar i ISO-format/)
    })

    it("does not say pain.001 can never be uploaded in SEB's internet bank", () => {
      expect(sv.salary_payments.steps_pain001_seb).not.toMatch(/^SEB tar inte emot pain\.001/)
      expect(en.salary_payments.steps_pain001_seb).not.toMatch(/^SEB does not accept pain\.001/)
    })
  })
})
