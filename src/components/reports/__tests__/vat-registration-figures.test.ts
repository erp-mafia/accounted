/**
 * The figures of a VAT registration in another country as they are drawn, in
 * both languages, from the hand-made company the report is proved with
 * (tests/fixtures/vat-registration-company.ts).
 */
import { createElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { companyBooks, PUBLISHED, reportOf, settledTwice } from '@/lib/vat/registration-report/__tests__/company-books'
import type { RegistrationReturnForm, RegistrationVoucher, VatRegistrationReport } from '@/lib/vat/registration-report/types'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement('a', { href, ...rest }, children),
}))

// The help texts open on a click: drawn with the rest here, so that each is read.
vi.mock('@/components/ui/help-popover', () => ({
  HelpPopover: ({ children }: { children: ReactNode }) => createElement('aside', null, children),
}))

const { VatRegistrationFigures } = await import('../VatRegistrationFigures')

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

/** The page as text, one space between the parts. A text that is missing or cannot be formatted throws. */
function draw(report: VatRegistrationReport, locale: 'sv' | 'en' = 'sv') {
  const html = renderToStaticMarkup(
    createElement(
      IntlProvider,
      {
        locale,
        messages: locale === 'sv' ? sv : en,
        timeZone: 'Europe/Stockholm',
        onError: (error) => {
          throw error
        },
      },
      createElement(VatRegistrationFigures, { report }),
    ),
  )
  const text = [...html.matchAll(/>([^<]+)</g)].map(([, part]) => part).join(' ').replace(/&#x27;/g, "'").replace(/[\s\u00a0\u202f]+/g, ' ')
  return { html, text }
}

const { report: Q3 } = reportOf(companyBooks(['quarterly', 2026, 3]), { published: PUBLISHED })
const voucher = (number: number): RegistrationVoucher => ({
  journal_entry_id: `entry-${number}`, voucher_series: 'A', voucher_number: number, entry_date: '2026-07-01', description: 'Verifikat',
})

describe('the figures of a VAT registration abroad, drawn', () => {
  it('shows the totals, the Dutch lines and the EU sales list of the hand-made company', () => {
    const { text } = draw(Q3)
    expect(text).toContain('Utgående moms 2 739,36 € 31 405,13 kr')
    expect(text).toContain('Ingående moms 849,00 € 9 753,68 kr')
    expect(text).toContain('Att betala 1 890,36 € 21 651,45 kr')
    expect(text).toContain('Raderna i den nederländska deklarationen')
    expect(text).toMatch(/3b [^€]*5 751 €/)
    expect(text).toContain('DE123456789')
    expect(text).toContain('Siffrorna stämmer med det som är bokfört på registreringens konton.')
  })

  it('says the same in English, with every text there', () => {
    const { text } = draw(Q3, 'en')
    expect(text).toContain('Output VAT 2 739,36 €')
    expect(text).toContain('Sales in the country, 21%')
    expect(text).toContain("The figures match what is booked on the registration's accounts.")
  })

  it('links an account to its ledger for the period, and a verifikat to itself', () => {
    const { html } = draw(Q3)
    expect(html).toMatch(/href="\/reports\/huvudbok\?account=3110&amp;[^"]*2026-07-01[^"]*2026-09-30[^"]*"/)
    expect(html).toContain(`href="/bookkeeping/${Q3.settlements[0]!.journal_entry_id}"`)
  })

  it('says to get back, without a minus sign, when the input VAT is the larger', () => {
    const totals = { ...Q3.totals, vat_to_pay: -120.5, vat_to_pay_sek: -1381 }
    expect(draw({ ...Q3, totals }).text).toContain('Att få tillbaka 120,50 € 1 381,00 kr')
  })

  it('shows a dash for an amount whose exchange rate is missing, never a zero', () => {
    const totals = { ...Q3.totals, output_vat: null, input_vat: null, vat_to_pay: null }
    const { text } = draw({ ...Q3, totals, return_form: null })
    expect(text).toContain('Utgående moms - 31 405,13 kr')
    expect(text).toContain('Att betala - 21 651,45 kr')
  })

  it('names twelve verifikat under a warning and counts the rest', () => {
    const warnings = [{ code: 'vat_without_sale', message_sv: 'Moms utan försäljning.', message_en: 'VAT without a sale.', vouchers: Array.from({ length: 15 }, (_, index) => voucher(index + 1)), documents: [] }]
    const { text } = draw({ ...Q3, warnings })
    expect(text).toContain('Något behöver kontrolleras innan du deklarerar, se nedan.')
    expect(text).toMatch(/A11 , A12 och 3 till, alla finns i Excel-filen/)
    expect(text).not.toContain('A13')
  })

  it('links an invoice under a warning to its own page, by its number or its date', () => {
    const documents = [
      { invoice_id: 'invoice-1', supplier_invoice_id: null, number: '1007', date: '2026-08-10' },
      { invoice_id: null, supplier_invoice_id: 'supplier-invoice-1', number: null, date: '2026-08-11' },
    ]
    const { html, text } = draw({ ...Q3, warnings: [{ code: 'documents_not_booked', message_sv: 'Inte bokförda.', message_en: 'Not booked.', vouchers: [], documents }] })
    expect(html).toMatch(/href="\/invoices\/invoice-1"[^>]*>1007</)
    expect(html).toContain('href="/supplier-invoices/supplier-invoice-1"')
    expect(text).toContain('Inte bokförda. 1007 , 2026-08-11')
  })

  it('has a text in both languages for everything a report can hold', () => {
    const amounts = { base: 1, base_sek: 11, accounts: ['3110'], voucher_count: 1 }
    const everything: VatRegistrationReport = {
      ...Q3,
      sales: (['local', 'reverse_charge', 'eu', 'export'] as const).flatMap((kind) =>
        [21, null].map((rate) => ({ ...amounts, kind, rate, vat: 0, vat_sek: 0, credited_base: -1, credited_vat: 0 }))),
      purchases: (['local_vat', 'local_reverse_charge', 'eu_acquisition', 'import', 'unknown'] as const).map((kind) => ({
        ...amounts, kind, rate: null, vat_owed: 0, vat_owed_sek: 0, vat_deductible: 0, vat_deductible_sek: 0,
      })),
      eu_sales: (['missing', 'malformed', 'not_other_eu_country'] as const).map((problem, index) => ({
        buyer_vat_number: null, buyer_name: null, customer_id: `customer-${index}`, amount: 1, amount_sek: 11, return_amount: 3_333, return_credited: 333, voucher_count: 1, problem,
      })),
      unplaced: (['vat_without_sale', 'vat_without_purchase', 'opening_balance'] as const).map((reason, index) => ({
        ...voucher(index + 1), reason, output_vat_sek: 1, input_vat_sek: 0,
      })),
      tie_out: { ok: false, rows: [{ purpose: 'output_vat', rate: null, accounts: ['2680'], ledger_sek: 5, figures_sek: 4, settled_sek: 0, unplaced_sek: 0, other_sek: 0, difference_sek: 1 }] },
    }
    const french: RegistrationReturnForm = { form: 'FR', lines: [{ line: '08', code: '0207', label_sv: 'Normalsats', label_en: 'Standard rate', base: 100, vat: 20 }], vat_to_pay: -20, notes: [] }
    for (const locale of ['sv', 'en'] as const) {
      expect(draw({ ...everything, exchange: { translated_vouchers: 2, source: 'ecb', missing_vouchers: 0 } }, locale).text).toContain('ECB')
      // The French list has a line for what was sold and one for what was credited, also while the form waits for an exchange rate.
      const registration = { ...Q3.registration, country: 'FR' }
      const { text } = draw({ ...everything, registration, return_form: french }, locale)
      expect(text).toMatch(/CA3.* 08 \(0207\)/)
      for (const list of [text, draw({ ...everything, registration, return_form: null }, locale).text]) {
        expect(list).toMatch(/(kod|code) 21 .*(kod|code) 25 .*3\D?333\D+333/)
        expect(list).toMatch(/^(?!.*(Landet vill ha|The country wants)).*(Frankrike vill ha|France wants)/)
      }
      const withoutForm = (country: string) => draw({ ...everything, registration: { ...registration, country }, return_form: null }, locale).text
      expect(withoutForm('NL')).toMatch(/(Till listan|For the list) .*3\D?333/)
      expect(withoutForm('PL')).not.toMatch(/Till listan|For the list/)
      expect(draw({ ...Q3, nil_return: true }, locale).text).toMatch(/nolldeklaration|nil return/)
      expect(draw({ ...Q3, nil_return: true, return_form: french }, locale).text).toMatch(/(rad|line) 27\b.*(rad|line) 22\b.* (nolldeklaration|nil return)/)
      expect(draw({ ...Q3, nil_return: true, return_form: null }, locale).text).toMatch(/nolldeklaration|nil return/)
    }
  })

  it('says how a settlement is known: by its account, or by nothing but the amount', () => {
    const { text } = draw({ ...Q3, settlements: settledTwice() })
    expect(text.match(/Momsavräkning(, känd på beloppet)?/g)).toEqual(['Momsavräkning, känd på beloppet', 'Momsavräkning'])
  })

  it('says that a country outside the EU may want another rate, and only then', () => {
    const exchange = { translated_vouchers: 2, source: 'ecb', missing_vouchers: 0 } as const
    const of = (country: string) => draw({ ...Q3, registration: { ...Q3.registration, country }, exchange, return_form: null }).text
    expect(of('NO')).toContain('ECB:s senaste kurs')
    expect(of('NO')).toContain('Landet är inte med i EU och kan kräva en annan kurs')
    expect(of('PL')).toContain('ECB:s senaste kurs')
    expect(of('PL')).not.toContain('inte med i EU')
  })
})
