import { describe, it, expect } from 'vitest'
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailText,
  generateInvoiceEmailSubject,
  generatePaymentConfirmationEmailHtml,
  generatePaymentConfirmationEmailSubject,
  generatePaymentConfirmationEmailText,
  invoiceEmailEditableTexts,
  invoiceEmailMessage,
} from '../invoice-templates'
import { makeCustomer, makeInvoice, makeCompanySettings } from '@/tests/helpers'
import type { PrintedInvoice } from '@/types'

const company = makeCompanySettings({
  company_name: 'Acme AB',
  bank_name: 'SEB',
  clearing_number: '5000',
  account_number: '1234567',
  iban: 'SE45 5000 0000 0583 9825 7466',
  bic: 'ESSESESS',
  org_number: '556677-8899',
  vat_number: 'SE556677889901',
  f_skatt: true,
})

const invoice = makeInvoice({
  invoice_number: '1042',
  invoice_date: '2026-05-22',
  due_date: '2026-06-21',
  currency: 'SEK',
  total: 12500,
})

describe('invoice email templates', () => {
  describe('Swedish customer (default)', () => {
    const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const data = { invoice, customer, company }

    it('uses Swedish chrome in HTML', () => {
      const html = generateInvoiceEmailHtml(data)
      expect(html).toContain('<html lang="sv">')
      expect(html).toContain('Faktura från Acme AB')
      expect(html).toContain('Att betala:')
      expect(html).toContain('Betalningsinformation')
      expect(html).toContain('Hej Erik,')
      expect(html).toContain('Med vänliga hälsningar,')
      expect(html).toContain('Innehar F-skattsedel')
    })

    it('renders the total with explicit SEK code, not "kr"', () => {
      const html = generateInvoiceEmailHtml(data)
      // sv-SE digit grouping: "12 500,00 SEK"
      expect(html).toMatch(/12[\s\u00a0]500,00 SEK/)
      expect(html).not.toContain('kr')
    })

    it('uses Swedish subject', () => {
      expect(generateInvoiceEmailSubject(data)).toBe('Faktura 1042 från Acme AB')
    })

    it('uses Swedish plain text body', () => {
      const text = generateInvoiceEmailText(data)
      expect(text).toContain('Hej Erik,')
      expect(text).toContain('Att betala:')
      expect(text).toContain('Förfallodatum:')
      expect(text).not.toContain('kr')
    })
  })

  describe('English customer', () => {
    const customer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })
    const data = { invoice, customer, company }

    it('uses English chrome in HTML', () => {
      const html = generateInvoiceEmailHtml(data)
      expect(html).toContain('<html lang="en">')
      expect(html).toContain('Invoice from Acme AB')
      expect(html).toContain('Total due:')
      expect(html).toContain('Payment information')
      expect(html).toContain('Hi Jane,')
      expect(html).toContain('Kind regards,')
      // F-skatt is statutory and stays Swedish in both locales.
      expect(html).toContain('Innehar F-skattsedel')
    })

    it('renders the total with explicit SEK code in English digit grouping', () => {
      const html = generateInvoiceEmailHtml(data)
      // en-US digit grouping: "12,500.00 SEK"
      expect(html).toContain('12,500.00 SEK')
      expect(html).not.toContain('kr')
    })

    it('uses English subject', () => {
      expect(generateInvoiceEmailSubject(data)).toBe('Invoice 1042 from Acme AB')
    })

    it('uses English plain text body', () => {
      const text = generateInvoiceEmailText(data)
      expect(text).toContain('Hi Jane,')
      expect(text).toContain('Total due:')
      expect(text).toContain('Due date:')
      expect(text).toContain('Thank you for your business')
      expect(text).not.toContain('kr')
    })
  })

  describe('credit note', () => {
    const creditInvoice = makeInvoice({
      invoice_number: '1043',
      invoice_date: '2026-05-22',
      due_date: '2026-05-22',
      currency: 'SEK',
      total: -5000,
      credited_invoice_id: 'inv-orig',
    })

    it('translates the credit-note body in English', () => {
      const customer = makeCustomer({ language: 'en' })
      const html = generateInvoiceEmailHtml({ invoice: creditInvoice, customer, company })
      expect(html).toContain('Credit note')
      expect(html).toContain('Attached you will find a credit note')
    })

    it('keeps the credit-note body in Swedish for sv customers', () => {
      const customer = makeCustomer({ language: 'sv' })
      const html = generateInvoiceEmailHtml({ invoice: creditInvoice, customer, company })
      expect(html).toContain('Kreditfaktura')
      expect(html).toContain('En kreditfaktura som rättar en tidigare faktura')
    })
  })

  describe('non-SEK currency', () => {
    const eurInvoice = makeInvoice({
      invoice_number: '1044',
      currency: 'EUR',
      total: 1000,
    })

    it('writes EUR code with the chosen locale grouping', () => {
      const enCustomer = makeCustomer({ language: 'en' })
      const enHtml = generateInvoiceEmailHtml({ invoice: eurInvoice, customer: enCustomer, company })
      expect(enHtml).toContain('1,000.00 EUR')

      const svCustomer = makeCustomer({ language: 'sv' })
      const svHtml = generateInvoiceEmailHtml({ invoice: eurInvoice, customer: svCustomer, company })
      expect(svHtml).toMatch(/1[\s\u00a0]000,00 EUR/)
    })
  })

  describe('custom email texts (invoice_email_texts)', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const enCustomer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })

    const fullOverrides = makeCompanySettings({
      company_name: 'Acme AB',
      invoice_email_texts: {
        sv: {
          subject: 'Er faktura {fakturanummer} \u2013 {f\u00f6retag}',
          greeting: 'Hejsan {f\u00f6rnamn}!',
          body: 'H\u00e4r kommer m\u00e5nadens faktura.',
          signoff: 'Allt gott,',
        },
        en: {
          subject: 'Your invoice {fakturanummer}',
          greeting: 'Hello {f\u00f6rnamn}!',
          body: "Please find this month's invoice attached.",
          signoff: 'Best,',
        },
      },
    })

    it('renders sv overrides in the HTML variant, keeping structural parts', () => {
      const html = generateInvoiceEmailHtml({ invoice, customer: svCustomer, company: fullOverrides, replyTo: 'faktura@acme.se' })
      expect(html).toContain('Hejsan Erik!')
      expect(html).toContain('H\u00e4r kommer m\u00e5nadens faktura.')
      expect(html).toContain('Allt gott,')
      expect(html).not.toContain('Tack f\u00f6r ditt f\u00f6rtroende')
      expect(html).not.toContain('Med v\u00e4nliga h\u00e4lsningar,')
      // Structural parts and the footer question line stay generated
      expect(html).toContain('Betalningsinformation')
      expect(html).toContain('Har du fr\u00e5gor om fakturan?')
    })

    it('renders sv overrides in the text variant', () => {
      const text = generateInvoiceEmailText({ invoice, customer: svCustomer, company: fullOverrides })
      expect(text).toContain('Hejsan Erik!')
      expect(text).toContain('H\u00e4r kommer m\u00e5nadens faktura.')
      expect(text).toContain('Allt gott,')
      expect(text).not.toContain('Med v\u00e4nliga h\u00e4lsningar,')
    })

    it('substitutes placeholders in the subject', () => {
      const subject = generateInvoiceEmailSubject({ invoice, customer: svCustomer, company: fullOverrides })
      expect(subject).toBe('Er faktura 1042 \u2013 Acme AB')
    })

    it('uses the en overrides for English customers', () => {
      const subject = generateInvoiceEmailSubject({ invoice, customer: enCustomer, company: fullOverrides })
      expect(subject).toBe('Your invoice 1042')
      const html = generateInvoiceEmailHtml({ invoice, customer: enCustomer, company: fullOverrides })
      expect(html).toContain('Hello Jane!')
    })

    it('falls back per language: sv-only overrides leave English customers on stock texts', () => {
      const svOnly = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: 'H\u00e4r kommer fakturan.' } },
      })
      const html = generateInvoiceEmailHtml({ invoice, customer: enCustomer, company: svOnly })
      expect(html).toContain('Hi Jane,')
      expect(html).toContain('Thank you for your business')
      expect(generateInvoiceEmailSubject({ invoice, customer: enCustomer, company: svOnly }))
        .toBe('Invoice 1042 from Acme AB')
    })

    it('falls back per field: only overridden fields change', () => {
      const bodyOnly = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: 'H\u00e4r kommer fakturan.' } },
      })
      const html = generateInvoiceEmailHtml({ invoice, customer: svCustomer, company: bodyOnly })
      expect(html).toContain('H\u00e4r kommer fakturan.')
      expect(html).toContain('Hej Erik,')
      expect(html).toContain('Med v\u00e4nliga h\u00e4lsningar,')
      expect(generateInvoiceEmailSubject({ invoice, customer: svCustomer, company: bodyOnly }))
        .toBe('Faktura 1042 fr\u00e5n Acme AB')
    })

    it('treats whitespace-only overrides as unset', () => {
      const blank = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: '   ', subject: '\n' } },
      })
      const html = generateInvoiceEmailHtml({ invoice, customer: svCustomer, company: blank })
      expect(html).toContain('Tack f\u00f6r ditt f\u00f6rtroende')
      expect(generateInvoiceEmailSubject({ invoice, customer: svCustomer, company: blank }))
        .toBe('Faktura 1042 fr\u00e5n Acme AB')
    })

    it('substitutes all six placeholders with per-language formatting', () => {
      const allPlaceholders = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: {
          sv: { body: '{fakturanummer} {kundnamn} {f\u00f6rnamn} {f\u00f6retag} {f\u00f6rfallodatum} {belopp}' },
          en: { body: '{fakturanummer} {kundnamn} {f\u00f6rnamn} {f\u00f6retag} {f\u00f6rfallodatum} {belopp}' },
        },
      })
      const svText = generateInvoiceEmailText({ invoice, customer: svCustomer, company: allPlaceholders })
      expect(svText).toContain('1042 Erik Andersson Erik Acme AB 2026-06-21')
      expect(svText).toMatch(/12[\s\u00a0]500,00 SEK/)

      const enText = generateInvoiceEmailText({ invoice, customer: enCustomer, company: allPlaceholders })
      expect(enText).toContain('1042 Jane Doe Jane Acme AB 2026-06-21 12,500.00 SEK')
    })

    it('leaves unknown placeholders literal', () => {
      const typo = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { subject: 'Faktura {fakturanumer}', body: 'Se {bilaga}' } },
      })
      expect(generateInvoiceEmailSubject({ invoice, customer: svCustomer, company: typo }))
        .toBe('Faktura {fakturanumer}')
      const text = generateInvoiceEmailText({ invoice, customer: svCustomer, company: typo })
      expect(text).toContain('Se {bilaga}')
    })

    it('is forgiving about placeholder case and spacing', () => {
      const spaced = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { greeting: 'Hej { F\u00f6rnamn }!' } },
      })
      const text = generateInvoiceEmailText({ invoice, customer: svCustomer, company: spaced })
      expect(text).toContain('Hej Erik!')
    })

    it('escapes HTML in custom texts but keeps the text variant verbatim', () => {
      const xss = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: '<script>alert(1)</script> & "quoted"' } },
      })
      const html = generateInvoiceEmailHtml({ invoice, customer: svCustomer, company: xss })
      expect(html).not.toContain('<script>')
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quoted&quot;')
      const text = generateInvoiceEmailText({ invoice, customer: svCustomer, company: xss })
      expect(text).toContain('<script>alert(1)</script> & "quoted"')
    })

    it('escapes substituted placeholder values in the HTML variant', () => {
      const trickyCustomer = makeCustomer({ name: 'Bj\u00f6rk & S\u00f6ner <AB>', language: 'sv' })
      const withName = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: 'Till {kundnamn}.' } },
      })
      const html = generateInvoiceEmailHtml({ invoice, customer: trickyCustomer, company: withName })
      expect(html).toContain('Till Bj\u00f6rk &amp; S\u00f6ner &lt;AB&gt;.')
      const text = generateInvoiceEmailText({ invoice, customer: trickyCustomer, company: withName })
      expect(text).toContain('Till Bj\u00f6rk & S\u00f6ner <AB>.')
    })

    it('converts newlines in the body to <br> in HTML and keeps them in text', () => {
      const multiline = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: 'Rad 1\nRad 2' } },
      })
      const html = generateInvoiceEmailHtml({ invoice, customer: svCustomer, company: multiline })
      expect(html).toContain('Rad 1<br>Rad 2')
      const text = generateInvoiceEmailText({ invoice, customer: svCustomer, company: multiline })
      expect(text).toContain('Rad 1\nRad 2')
    })

    it('flattens newlines in a custom subject (header injection)', () => {
      const inject = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: {
          sv: { subject: 'Faktura {fakturanummer}\r\nBcc: attacker@example.com' },
        },
      })
      const subject = generateInvoiceEmailSubject({ invoice, customer: svCustomer, company: inject })
      expect(subject).toBe('Faktura 1042 Bcc: attacker@example.com')
      expect(subject).not.toMatch(/[\r\n]/)
    })

    it('does not re-substitute placeholder-like values (single pass)', () => {
      const weirdCustomer = makeCustomer({ name: '{belopp} AB', language: 'sv' })
      const greetByName = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { greeting: 'Hej {kundnamn}!' } },
      })
      const text = generateInvoiceEmailText({ invoice, customer: weirdCustomer, company: greetByName })
      expect(text).toContain('Hej {belopp} AB!')
    })

    it('ignores overrides on credit notes', () => {
      const creditInvoice = makeInvoice({
        invoice_number: '1043',
        due_date: '2026-05-22',
        currency: 'SEK',
        total: -5000,
        credited_invoice_id: 'inv-orig',
      })
      const html = generateInvoiceEmailHtml({ invoice: creditInvoice, customer: svCustomer, company: fullOverrides })
      expect(html).toContain('En kreditfaktura som rättar en tidigare faktura')
      expect(html).not.toContain('H\u00e4r kommer m\u00e5nadens faktura.')
      expect(generateInvoiceEmailSubject({ invoice: creditInvoice, customer: svCustomer, company: fullOverrides }))
        .toBe('Kreditfaktura 1043 fr\u00e5n Acme AB')
    })

    it('ignores overrides on proforma invoices', () => {
      const proforma = makeInvoice({ invoice_number: '1044', document_type: 'proforma' })
      const html = generateInvoiceEmailHtml({ invoice: proforma, customer: svCustomer, company: fullOverrides })
      expect(html).toContain('Tack f\u00f6r ditt f\u00f6rtroende')
      expect(html).not.toContain('H\u00e4r kommer m\u00e5nadens faktura.')
      expect(generateInvoiceEmailSubject({ invoice: proforma, customer: svCustomer, company: fullOverrides }))
        .toBe('Proformafaktura 1044 fr\u00e5n Acme AB')
    })

    it('ignores overrides on delivery notes', () => {
      const deliveryNote = makeInvoice({ invoice_number: '1045', document_type: 'delivery_note' })
      const html = generateInvoiceEmailHtml({ invoice: deliveryNote, customer: svCustomer, company: fullOverrides })
      expect(html).not.toContain('H\u00e4r kommer m\u00e5nadens faktura.')
      expect(generateInvoiceEmailSubject({ invoice: deliveryNote, customer: svCustomer, company: fullOverrides }))
        .toBe('F\u00f6ljesedel 1045 fr\u00e5n Acme AB')
    })

    it('ignores overrides on quotes', () => {
      const quote = makeInvoice({
        invoice_number: 'OF-001',
        document_type: 'quote',
        valid_until: '2026-10-02',
        quote_status: 'open',
      })
      const html = generateInvoiceEmailHtml({ invoice: quote, customer: svCustomer, company: fullOverrides })
      expect(html).toContain('V\u00e5r offert \u00e4r bifogad')
      expect(html).not.toContain('H\u00e4r kommer m\u00e5nadens faktura.')
      expect(generateInvoiceEmailSubject({ invoice: quote, customer: svCustomer, company: fullOverrides }))
        .toBe('Offert OF-001 fr\u00e5n Acme AB')
    })
  })

  // The editor's "Redigera text för den här fakturan": one send's own
  // subject and message (SendInvoiceSchema email_subject / email_body).
  describe('this send\'s own subject and message (overrides)', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const companyTexts = makeCompanySettings({
      company_name: 'Acme AB',
      invoice_email_texts: {
        sv: { subject: 'Er faktura {fakturanummer}', greeting: 'Hejsan {förnamn}!', body: 'Månadens faktura.', signoff: 'Allt gott,' },
      },
    })
    const overrides = { subject: 'Faktura {fakturanummer} för maj', body: 'Hej igen!\nHär är majfakturan, {belopp}.' }

    it('wins over the company texts in the subject, HTML and text variants', () => {
      const data = { invoice, customer: svCustomer, company: companyTexts, overrides }
      expect(generateInvoiceEmailSubject(data)).toBe('Faktura 1042 för maj')
      const html = generateInvoiceEmailHtml(data)
      expect(html).toMatch(/Hej igen!<br>Här är majfakturan, 12[\s\u00a0]500,00 SEK\./)
      expect(html).not.toContain('Månadens faktura.')
      // Only the subject and the message are replaced.
      expect(html).toContain('Hejsan Erik!')
      expect(html).toContain('Allt gott,')
      const text = generateInvoiceEmailText(data)
      expect(text).toMatch(/Hej igen!\nHär är majfakturan, 12[\s\u00a0]500,00 SEK\./)
    })

    it('replaces the stock texts when the company has none', () => {
      const data = { invoice, customer: svCustomer, company, overrides }
      expect(generateInvoiceEmailSubject(data)).toBe('Faktura 1042 för maj')
      expect(generateInvoiceEmailHtml(data)).not.toContain('Tack för ditt förtroende')
    })

    it('applies to every document type: the user wrote it for this one', () => {
      const creditInvoice = makeInvoice({ invoice_number: '1043', total: -5000, credited_invoice_id: 'inv-orig' })
      const data = { invoice: creditInvoice, customer: svCustomer, company: companyTexts, overrides }
      expect(generateInvoiceEmailSubject(data)).toBe('Faktura 1043 för maj')
      expect(generateInvoiceEmailHtml(data)).toContain('Hej igen!')
    })

    it('treats empty, whitespace-only and null overrides as none', () => {
      for (const blank of ['', '   ', null]) {
        const data = { invoice, customer: svCustomer, company: companyTexts, overrides: { subject: blank, body: blank } }
        expect(generateInvoiceEmailSubject(data)).toBe('Er faktura 1042')
        expect(generateInvoiceEmailHtml(data)).toContain('Månadens faktura.')
      }
    })

    it('escapes the message in HTML and keeps the subject on one line', () => {
      const data = {
        invoice,
        customer: svCustomer,
        company,
        overrides: { subject: 'Faktura\r\nBcc: x@example.test', body: '<b>Hej</b>' },
      }
      expect(generateInvoiceEmailSubject(data)).toBe('Faktura Bcc: x@example.test')
      const html = generateInvoiceEmailHtml(data)
      expect(html).toContain('&lt;b&gt;Hej&lt;/b&gt;')
      expect(html).not.toContain('<b>Hej</b>')
    })
  })

  // The text saved on the document from the editor's Mejl tab
  // (invoices.email_subject / email_body).
  describe('the text saved on the document', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const companyTexts = makeCompanySettings({
      company_name: 'Acme AB',
      invoice_email_texts: { sv: { subject: 'Er faktura {fakturanummer}', body: 'Månadens faktura.' } },
    })
    const saved = { ...invoice, email_subject: 'Faktura {fakturanummer} för maj', email_body: 'Här är majfakturan.' }

    it('wins over the company texts in every variant and in what editing starts from', () => {
      const data = { invoice: saved, customer: svCustomer, company: companyTexts }
      expect(generateInvoiceEmailSubject(data)).toBe('Faktura 1042 för maj')
      expect(generateInvoiceEmailHtml(data)).toContain('Här är majfakturan.')
      expect(generateInvoiceEmailText(data)).toContain('Här är majfakturan.')
      expect(generateInvoiceEmailHtml(data)).not.toContain('Månadens faktura.')
      expect(invoiceEmailEditableTexts(data)).toEqual({
        subject: 'Faktura {fakturanummer} för maj',
        body: 'Här är majfakturan.',
      })
    })

    it('gives way to the text of one send, field by field', () => {
      const data = { invoice: saved, customer: svCustomer, company: companyTexts, overrides: { subject: 'Påminnelse' } }
      expect(generateInvoiceEmailSubject(data)).toBe('Påminnelse')
      expect(generateInvoiceEmailText(data)).toContain('Här är majfakturan.')
    })

    it('is not sent when the send clears the field: the company text goes', () => {
      const data = { invoice: saved, customer: svCustomer, company: companyTexts, overrides: { subject: '', body: ' ' } }
      expect(generateInvoiceEmailSubject(data)).toBe('Er faktura 1042')
      expect(generateInvoiceEmailText(data)).toContain('Månadens faktura.')
      expect(generateInvoiceEmailText(data)).not.toContain('Här är majfakturan.')
    })
  })

  // What "Redigera text för den här fakturan" starts from: the texts with
  // their placeholders, so the edited subject gets the number the send
  // allocates rather than the preview's predicted one.
  describe('invoiceEmailEditableTexts', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const enCustomer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })

    it('is the stock subject and message with the placeholders left in', () => {
      expect(invoiceEmailEditableTexts({ invoice, customer: svCustomer, company })).toEqual({
        subject: 'Faktura {fakturanummer} från {företag}',
        body: 'Tack för ditt förtroende! Fakturan är bifogad.',
      })
      expect(invoiceEmailEditableTexts({ invoice, customer: enCustomer, company })).toEqual({
        subject: 'Invoice {fakturanummer} from {företag}',
        body: 'Thank you for your business. Attached you will find your invoice.',
      })
    })

    it('is the company text, unsubstituted, when one is set', () => {
      const companyTexts = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { subject: 'Er faktura {fakturanummer}', body: 'Månadens faktura, {belopp}.' } },
      })
      expect(invoiceEmailEditableTexts({ invoice, customer: svCustomer, company: companyTexts })).toEqual({
        subject: 'Er faktura {fakturanummer}',
        body: 'Månadens faktura, {belopp}.',
      })
    })

    it('is this send\'s own text when given', () => {
      const data = { invoice, customer: svCustomer, company, overrides: { subject: ' Hej {förnamn} ', body: null } }
      expect(invoiceEmailEditableTexts(data)).toEqual({
        subject: 'Hej {förnamn}',
        body: 'Tack för ditt förtroende! Fakturan är bifogad.',
      })
    })

    it('names the document type: a quote keeps its own stock message', () => {
      const quote = makeInvoice({ invoice_number: 'OF-001', due_date: '2026-10-02', valid_until: '2026-10-02', document_type: 'quote' })
      const texts = invoiceEmailEditableTexts({ invoice: quote, customer: svCustomer, company })
      expect(texts.subject).toBe('Offert {fakturanummer} från {företag}')
      expect(texts.body).toContain('Offerten är giltig till 2026-10-02')
    })
  })

  // What the send dialog shows under the subject: the message as the
  // customer reads it.
  describe('invoiceEmailMessage', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })

    it('is the stock message for a faktura', () => {
      expect(invoiceEmailMessage({ invoice, customer: svCustomer, company })).toBe(
        'Tack för ditt förtroende! Fakturan är bifogad.',
      )
    })

    it('fills the placeholders of the company text and of this send\'s own text', () => {
      const companyTexts = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: 'Hej {förnamn}, här är faktura {fakturanummer}.' } },
      })
      const numbered = { ...invoice, invoice_number: 'F-2026-7' }
      expect(invoiceEmailMessage({ invoice: numbered, customer: svCustomer, company: companyTexts })).toBe(
        'Hej Erik, här är faktura F-2026-7.',
      )
      expect(
        invoiceEmailMessage({ invoice: numbered, customer: svCustomer, company, overrides: { body: 'Faktura {fakturanummer} bifogad.' } }),
      ).toBe('Faktura F-2026-7 bifogad.')
    })
  })

  // An order confirmation is not a payment request either: the mail names the
  // order, the delivery it asks for and its sum.
  describe('order confirmation (orderbekräftelse)', () => {
    const confirmation: PrintedInvoice = {
      ...makeInvoice({
        invoice_number: 'OR-7',
        invoice_date: '2026-09-02',
        due_date: '2026-09-02',
        delivery_date: '2026-09-20',
        currency: 'SEK',
        total: 12500,
      }),
      document_type: 'order_confirmation',
    }
    const svCustomer = makeCustomer({ name: 'Kund AB', customer_type: 'swedish_business', email: 'kund@example.se', language: 'sv' })
    const enCustomer = makeCustomer({ name: 'Buyer Ltd', customer_type: 'swedish_business', email: 'buyer@example.com', language: 'en' })
    const sv = { invoice: confirmation, customer: svCustomer, company, replyTo: 'order@acme.se' }

    it('is named an order confirmation in the subject, in both languages', () => {
      expect(generateInvoiceEmailSubject(sv)).toBe('Orderbekräftelse OR-7 från Acme AB')
      expect(generateInvoiceEmailSubject({ ...sv, customer: enCustomer })).toBe('Order confirmation OR-7 from Acme AB')
    })

    it('states the order and asks for no payment, in the HTML and the text alike', () => {
      for (const mail of [generateInvoiceEmailHtml(sv), generateInvoiceEmailText(sv)]) {
        expect(mail).toContain('Tack för din beställning! Orderbekräftelsen är bifogad.')
        expect(mail).toContain('Ordernummer:')
        expect(mail).toContain('Orderdatum:')
        expect(mail).toContain('Önskad leverans:')
        expect(mail).toContain('2026-09-20')
        expect(mail).toContain('Summa:')
        expect(mail).toContain('Har du frågor om ordern?')
        expect(mail).not.toContain('Förfallodatum')
        expect(mail).not.toContain('Att betala')
        expect(mail).not.toContain('Betalningsinformation')
        expect(mail).not.toContain('faktura')
      }
    })

    it('leaves out the seller\'s VAT number, as its PDF does; the quote keeps it', () => {
      const seller = makeCompanySettings({ company_name: 'Acme AB' })
      const quote: PrintedInvoice = { ...confirmation, document_type: 'quote' }
      for (const generate of [generateInvoiceEmailHtml, generateInvoiceEmailText]) {
        expect(generate({ ...sv, company: seller })).not.toContain(seller.vat_number)
        expect(generate({ ...sv, company: seller, invoice: quote })).toContain(seller.vat_number)
      }
    })

    it('leaves the delivery row out of an order without one', () => {
      const noDelivery = { ...sv, invoice: { ...confirmation, delivery_date: null } }
      for (const mail of [generateInvoiceEmailHtml(noDelivery), generateInvoiceEmailText(noDelivery)]) {
        expect(mail).not.toContain('Önskad leverans')
        expect(mail).not.toContain('Förfallodatum')
      }
    })

    it('takes this send\'s own text, never the company\'s invoice texts', () => {
      const own = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { subject: 'Faktura från oss', body: 'Här är fakturan.' } },
      })
      expect(generateInvoiceEmailSubject({ ...sv, company: own })).toBe('Orderbekräftelse OR-7 från Acme AB')
      expect(invoiceEmailMessage({ ...sv, company: own })).toBe('Tack för din beställning! Orderbekräftelsen är bifogad.')
      expect(generateInvoiceEmailText({ ...sv, company: own, overrides: { body: 'Vi har tagit emot ordern.' } }))
        .toContain('Vi har tagit emot ordern.')
    })
  })

  // A quote (offert) is not a payment request: the mail states the expiry
  // instead of a due date and carries no payment details or pay-online CTA.
  describe('quote (offert)', () => {
    const quote = makeInvoice({
      invoice_number: 'OF-001',
      invoice_date: '2026-09-02',
      due_date: '2026-10-02',
      valid_until: '2026-10-02',
      quote_status: 'open',
      document_type: 'quote',
      currency: 'SEK',
      total: 12500,
      payment_link_url: 'https://buy.stripe.com/test_quote',
    })
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const enCustomer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })

    it('uses the Swedish quote subject', () => {
      expect(generateInvoiceEmailSubject({ invoice: quote, customer: svCustomer, company }))
        .toBe('Offert OF-001 fr\u00e5n Acme AB')
    })

    it('uses the English quote subject', () => {
      expect(generateInvoiceEmailSubject({ invoice: quote, customer: enCustomer, company }))
        .toBe('Quote OF-001 from Acme AB')
    })

    it('sv HTML: attached quote, Giltig till, no payment section and no pay-online button', () => {
      const html = generateInvoiceEmailHtml({ invoice: quote, customer: svCustomer, company, replyTo: 'faktura@acme.se' })
      expect(html).toContain('Offert fr\u00e5n Acme AB')
      expect(html).toContain('Offertnummer:')
      expect(html).toContain('Offertdatum:')
      expect(html).toContain('V\u00e5r offert \u00e4r bifogad. Offerten \u00e4r giltig till 2026-10-02.')
      expect(html).toContain('Giltig till:')
      expect(html).toContain('2026-10-02')
      expect(html).not.toContain('F\u00f6rfallodatum:')
      expect(html).not.toContain('Betalningsinformation')
      expect(html).not.toContain('Betala online')
      expect(html).not.toContain('buy.stripe.com')
      expect(html).toContain('Har du fr\u00e5gor om offerten?')
      expect(html).not.toContain('Har du fr\u00e5gor om fakturan?')
    })

    it('en HTML: attached quote, Valid until, no payment section and no pay-online button', () => {
      const html = generateInvoiceEmailHtml({ invoice: quote, customer: enCustomer, company, replyTo: 'faktura@acme.se' })
      expect(html).toContain('Quote from Acme AB')
      expect(html).toContain('Quote number:')
      expect(html).toContain('Attached you will find our quote. The quote is valid until 2026-10-02.')
      expect(html).toContain('Valid until:')
      expect(html).not.toContain('Due date:')
      expect(html).not.toContain('Payment information')
      expect(html).not.toContain('Pay online')
      expect(html).toContain('Questions about the quote?')
    })

    it('plain text mirrors the HTML in both languages', () => {
      const sv = generateInvoiceEmailText({ invoice: quote, customer: svCustomer, company })
      expect(sv).toContain('Offert fr\u00e5n Acme AB')
      expect(sv).toContain('Offerten \u00e4r giltig till 2026-10-02.')
      expect(sv).toContain('Giltig till: 2026-10-02')
      expect(sv).not.toContain('F\u00f6rfallodatum:')
      expect(sv).not.toContain('Betalningsinformation')
      expect(sv).not.toContain('Betala online')
      expect(sv).not.toContain('buy.stripe.com')

      const en = generateInvoiceEmailText({ invoice: quote, customer: enCustomer, company })
      expect(en).toContain('Quote from Acme AB')
      expect(en).toContain('The quote is valid until 2026-10-02.')
      expect(en).toContain('Valid until: 2026-10-02')
      expect(en).not.toContain('Due date:')
      expect(en).not.toContain('Payment information')
      expect(en).not.toContain('Pay online')
    })

    it('falls back to due_date when valid_until is missing on an older row', () => {
      const legacy = makeInvoice({ ...quote, valid_until: null })
      const text = generateInvoiceEmailText({ invoice: legacy, customer: svCustomer, company })
      expect(text).toContain('Giltig till: 2026-10-02')
    })

    // The grand total sits right above the "not a payment request" notice,
    // so it must not be labelled as an amount due.
    it('labels the total Summa / Total, never Att betala / Total due', () => {
      const svHtml = generateInvoiceEmailHtml({ invoice: quote, customer: svCustomer, company })
      const svText = generateInvoiceEmailText({ invoice: quote, customer: svCustomer, company })
      expect(svHtml).toContain('Summa:')
      expect(svHtml).not.toContain('Att betala')
      expect(svText).toContain('Summa: 12 500,00 SEK')
      expect(svText).not.toContain('Att betala')

      const enHtml = generateInvoiceEmailHtml({ invoice: quote, customer: enCustomer, company })
      const enText = generateInvoiceEmailText({ invoice: quote, customer: enCustomer, company })
      expect(enHtml).toContain('Total:')
      expect(enHtml).not.toContain('Total due')
      expect(enText).toContain('Total: 12,500.00 SEK')
      expect(enText).not.toContain('Total due')
    })
  })

  describe('payment link (payment_link_url)', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const linkUrl = 'https://buy.stripe.com/test_abc123'

    it('renders a pay-online button in HTML and the URL in plain text when set', () => {
      const linked = makeInvoice({ invoice_number: '1042', payment_link_url: linkUrl })
      const html = generateInvoiceEmailHtml({ invoice: linked, customer: svCustomer, company })
      expect(html).toContain(`href="${linkUrl}"`)
      expect(html).toContain('Betala online')
      const text = generateInvoiceEmailText({ invoice: linked, customer: svCustomer, company })
      expect(text).toContain(`Betala online: ${linkUrl}`)
    })

    it('uses the English label for English customers', () => {
      const enCustomer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })
      const linked = makeInvoice({ invoice_number: '1042', payment_link_url: linkUrl })
      const html = generateInvoiceEmailHtml({ invoice: linked, customer: enCustomer, company })
      expect(html).toContain('Pay online')
      expect(html).not.toContain('Betala online')
    })

    it('omits the button when no link is set', () => {
      const html = generateInvoiceEmailHtml({ invoice, customer: svCustomer, company })
      expect(html).not.toContain('Betala online')
      const text = generateInvoiceEmailText({ invoice, customer: svCustomer, company })
      expect(text).not.toContain('Betala online')
    })

    it('hides the button on credit notes even if a link is present on the row', () => {
      const creditNote = makeInvoice({
        invoice_number: '1043',
        credited_invoice_id: 'inv-orig',
        total: -5000,
        payment_link_url: linkUrl,
      })
      const html = generateInvoiceEmailHtml({ invoice: creditNote, customer: svCustomer, company })
      expect(html).not.toContain('Betala online')
    })

    it('escapes quote characters in the URL for the href attribute', () => {
      const sneaky = 'https://pay.example.se/x?a="onmouseover=alert(1)'
      const linked = makeInvoice({ invoice_number: '1042', payment_link_url: sneaky })
      const html = generateInvoiceEmailHtml({ invoice: linked, customer: svCustomer, company })
      expect(html).not.toContain('a="onmouseover')
      expect(html).toContain('&quot;onmouseover=alert(1)')
    })
  })

  describe('Autogiro (autogiro_payer_number): says it is debited, never asks to be paid', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const bgCompany = makeCompanySettings({ ...company, bankgiro: '123-4567', swish: '1234567890', invoice_show_swish: true })
    const autogiroInvoice = makeInvoice({
      invoice_number: '1042',
      due_date: '2026-06-21',
      total: 12500,
      autogiro_payer_number: '556677',
      payment_link_url: 'https://buy.stripe.com/test_abc123',
    })

    it('HTML: the Autogiro heading, the sentence and the payer number; no giro, OCR, account or pay-online button', () => {
      const html = generateInvoiceEmailHtml({ invoice: autogiroInvoice, customer: svCustomer, company: bgCompany })
      expect(html).toContain('Autogiro')
      expect(html).toContain('Beloppet dras från ditt konto via Autogiro på förfallodagen.')
      expect(html).toContain('Betalarnummer:')
      expect(html).toContain('556677')
      expect(html).not.toContain('Betalningsinformation')
      expect(html).not.toContain('Bankgiro:')
      expect(html).not.toContain('OCR/Referens:')
      expect(html).not.toContain('Bankkonto:')
      expect(html).not.toContain('Swish:')
      expect(html).not.toContain('Betala online')
      // The amount still shows.
      expect(html).toContain('Att betala:')
      expect(html).toMatch(/12[\s\u00a0]500,00 SEK/)
    })

    it('plain text says the same', () => {
      const text = generateInvoiceEmailText({ invoice: autogiroInvoice, customer: svCustomer, company: bgCompany })
      expect(text).toContain('Autogiro:\nBeloppet dras från ditt konto via Autogiro på förfallodagen.\nBetalarnummer: 556677\n')
      expect(text).not.toContain('Bankgiro:')
      expect(text).not.toContain('OCR/Referens:')
      expect(text).not.toContain('Betala online')
      expect(text).toContain('Att betala:')
    })

    it('English for an English customer', () => {
      const enCustomer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })
      const html = generateInvoiceEmailHtml({ invoice: autogiroInvoice, customer: enCustomer, company: bgCompany })
      expect(html).toContain('The amount is debited from your account by Autogiro on the due date.')
      expect(html).toContain('Payer number:')
      expect(html).not.toContain('Payment information')
      expect(html).not.toContain('Pay online')
      const text = generateInvoiceEmailText({ invoice: autogiroInvoice, customer: enCustomer, company: bgCompany })
      expect(text).toContain('Payer number: 556677')
    })

    it('a credit note carries no payment block at all, payer number or not', () => {
      const creditNote = makeInvoice({ invoice_number: '1043', credited_invoice_id: 'inv-orig', total: -5000, autogiro_payer_number: '556677' })
      const html = generateInvoiceEmailHtml({ invoice: creditNote, customer: svCustomer, company: bgCompany })
      expect(html).not.toContain('Autogiro')
      expect(html).not.toContain('Betalarnummer')
    })
  })

  describe('öresavrundning: "Att betala" matches the PDF', () => {
    const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })

    it('rounds the SEK total to whole kronor when rounding is on (company default)', () => {
      const oreInvoice = makeInvoice({ invoice_number: '1042', total: 1234.56 })
      const html = generateInvoiceEmailHtml({ invoice: oreInvoice, customer: svCustomer, company })
      expect(html).toMatch(/1[\s ]235,00 SEK/)
      expect(html).not.toContain('234,56')
      const text = generateInvoiceEmailText({ invoice: oreInvoice, customer: svCustomer, company })
      expect(text).toMatch(/Att betala: 1[\s ]235,00 SEK/)
    })

    it('keeps the exact öre when the per-invoice flag turns rounding off', () => {
      const exactInvoice = makeInvoice({ invoice_number: '1042', total: 1234.56, ore_rounding: false })
      const html = generateInvoiceEmailHtml({ invoice: exactInvoice, customer: svCustomer, company })
      expect(html).toMatch(/1[\s ]234,56 SEK/)
      expect(html).not.toMatch(/1[\s ]235,00 SEK/)
    })

    it('does not round non-SEK invoices', () => {
      const eurInvoice = makeInvoice({ invoice_number: '1042', currency: 'EUR', total: 1234.56 })
      const text = generateInvoiceEmailText({ invoice: eurInvoice, customer: svCustomer, company })
      expect(text).toMatch(/1[\s ]234,56 EUR/)
    })

    it('uses the matching EUR payment account in both email variants', () => {
      const eurInvoice = makeInvoice({ invoice_number: '1042', currency: 'EUR', total: 1234.56 })
      const multiCurrencyCompany = makeCompanySettings({
        bank_name: 'Legacy SEK Bank',
        clearing_number: '5037',
        account_number: '1231231',
        iban: 'SE0011111111111111111111',
        bic: 'NDEASESS',
        invoice_payment_accounts: {
          EUR: {
            bank_name: 'Mock ASPSP',
            clearing_number: null,
            account_number: null,
            bankgiro: null,
            plusgiro: null,
            swish: null,
            iban: 'SE4550000000058398257466',
            bic: 'ESSESESS',
          },
        },
      })

      const data = { invoice: eurInvoice, customer: svCustomer, company: multiCurrencyCompany }
      const html = generateInvoiceEmailHtml(data)
      const text = generateInvoiceEmailText(data)

      // An IBAN payee prints IBAN and BIC; the bank name only rides along
      // with a domestic account number (the merged Bankkonto row).
      for (const rendered of [html, text]) {
        expect(rendered).toContain('SE45 5000 0000 0583 9825 7466')
        expect(rendered).toContain('ESSESESS')
        expect(rendered).not.toContain('Legacy SEK Bank')
        expect(rendered).not.toContain('5037-1231231')
        expect(rendered).not.toContain('SE00 1111 1111 1111 1111 1111')
        expect(rendered).not.toContain('NDEASESS')
      }
    })

    it('subtracts the ROT/RUT deduction so the email states what the customer owes', () => {
      const rotInvoice = makeInvoice({ invoice_number: '1042', total: 1234.56, deduction_total: 500 })
      const html = generateInvoiceEmailHtml({ invoice: rotInvoice, customer: svCustomer, company })
      expect(html).toContain('735,00 SEK')
      const text = generateInvoiceEmailText({ invoice: rotInvoice, customer: svCustomer, company })
      expect(text).toContain('Att betala: 735,00 SEK')
    })

    it('uses the rounded amount for the {belopp} placeholder', () => {
      const withBelopp = makeCompanySettings({
        company_name: 'Acme AB',
        invoice_email_texts: { sv: { body: 'Summa: {belopp}' } },
      })
      const oreInvoice = makeInvoice({ invoice_number: '1042', total: 1234.56 })
      const text = generateInvoiceEmailText({ invoice: oreInvoice, customer: svCustomer, company: withBelopp })
      expect(text).toMatch(/Summa: 1[\s ]235,00 SEK/)
    })
  })
})

// #1693: the betalningsbekräftelse mail. Customer-language driven like the
// invoice mail, but it never lists payment details (nothing is due) and never
// applies the company's custom invoice texts.
describe('payment confirmation email templates', () => {
  const paidInvoice = {
    ...makeInvoice({
      invoice_number: '1042',
      invoice_date: '2026-05-22',
      currency: 'SEK',
      total: 12500,
      status: 'paid',
      paid_amount: 12500,
      remaining_amount: 0,
      paid_at: '2026-06-10T12:00:00+00:00',
    }),
    payment_ore: 0,
  }
  const customText = makeCompanySettings({
    company_name: 'Acme AB',
    invoice_email_texts: { sv: { subject: 'Egen rubrik {fakturanummer}', body: 'Egen text' } },
  })

  describe('Swedish customer', () => {
    const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
    const data = { invoice: paidInvoice, customer, company }

    it('subject names the invoice and the sender', () => {
      expect(generatePaymentConfirmationEmailSubject(data)).toBe(
        'Betalningsbekräftelse för faktura 1042 från Acme AB',
      )
    })

    it('html confirms the payment with date and amount, without payment details', () => {
      const html = generatePaymentConfirmationEmailHtml(data)
      expect(html).toContain('<html lang="sv">')
      expect(html).toContain('Betalningsbekräftelse från Acme AB')
      expect(html).toContain('Hej Erik,')
      expect(html).toContain('faktura 1042 är betald i sin helhet')
      expect(html).toContain('2026-06-10')
      expect(html).toContain('12\u00a0500,00 SEK')
      expect(html).not.toContain('Betalningsinformation')
      expect(html).not.toContain('Att betala:')
    })

    it('text mirrors the html', () => {
      const text = generatePaymentConfirmationEmailText(data)
      expect(text).toContain('Betalningsbekräftelse från Acme AB')
      expect(text).toContain('Betald: 2026-06-10')
      expect(text).toContain('Betalt belopp: 12\u00a0500,00 SEK')
      expect(text).not.toContain('IBAN')
    })

    it('states the 688 kr the customer paid, not the 687,50 kr that took off the invoice', () => {
      const rounded = { ...data, invoice: { ...paidInvoice, total: 687.5, paid_amount: 687.5, payment_ore: 0.5 } }
      expect(generatePaymentConfirmationEmailText(rounded)).toContain('Betalt belopp: 688,00 SEK')
      const html = generatePaymentConfirmationEmailHtml(rounded)
      expect(html).toContain('688,00 SEK')
      expect(html).not.toContain('687,50')
    })

    it('ignores the company custom invoice texts', () => {
      const subject = generatePaymentConfirmationEmailSubject({ ...data, company: customText })
      expect(subject).toBe('Betalningsbekräftelse för faktura 1042 från Acme AB')
      expect(generatePaymentConfirmationEmailHtml({ ...data, company: customText })).not.toContain('Egen text')
    })

    it('omits the paid date when paid_at was never recorded', () => {
      const text = generatePaymentConfirmationEmailText({
        ...data,
        invoice: { ...paidInvoice, paid_at: null },
      })
      expect(text).not.toContain('Betald:')
      expect(text).toContain('Betalt belopp:')
    })
  })

  describe('English customer', () => {
    const customer = makeCustomer({ name: 'John Smith', customer_type: 'individual', email: 'john@example.com', language: 'en' })
    const data = { invoice: paidInvoice, customer, company }

    it('uses English chrome', () => {
      expect(generatePaymentConfirmationEmailSubject(data)).toBe(
        'Payment confirmation for invoice 1042 from Acme AB',
      )
      const html = generatePaymentConfirmationEmailHtml(data)
      expect(html).toContain('<html lang="en">')
      expect(html).toContain('Hi John,')
      expect(html).toContain('invoice 1042 has been paid in full')
      expect(html).toContain('12,500.00 SEK')
      const text = generatePaymentConfirmationEmailText(data)
      expect(text).toContain('Paid on: 2026-06-10')
      expect(text).toContain('Amount paid: 12,500.00 SEK')
    })
  })
})

describe('greeting name (issue: "Hej {förnamn}" printed the first word of the firm)', () => {
  it('greets by the contact person first name when one is set', () => {
    const customer = makeCustomer({ name: 'Exempel Bygg AB', contact_person: 'Anna Svensson', language: 'sv' })
    const html = generateInvoiceEmailHtml({ invoice, customer, company })
    expect(html).toContain('Hej Anna,')
    expect(generateInvoiceEmailText({ invoice, customer, company })).toContain('Hej Anna,')
  })

  it('greets a company without a contact person by its full name, never a truncated one', () => {
    const customer = makeCustomer({ name: 'Exempel Bygg AB', contact_person: null, language: 'sv' })
    const html = generateInvoiceEmailHtml({ invoice, customer, company })
    expect(html).toContain('Hej Exempel Bygg AB,')
    expect(html).not.toContain('Hej Exempel,')
  })

  it('feeds the same name into the {förnamn} placeholder of custom texts', () => {
    const customer = makeCustomer({ name: 'Exempel Bygg AB', contact_person: 'Anna Svensson', language: 'sv' })
    const custom = makeCompanySettings({
      ...company,
      invoice_email_texts: { sv: { greeting: 'Hejsan {förnamn}!' } },
    })
    expect(generateInvoiceEmailText({ invoice, customer, company: custom })).toContain('Hejsan Anna!')
  })
})

describe('payment reference matches the PDF payment box', () => {
  const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })

  it('shows the bankgiro and the OCR reference (with its Luhn check digit) exactly like the PDF', () => {
    const bgCompany = makeCompanySettings({ ...company, bankgiro: '123-4567' })
    const html = generateInvoiceEmailHtml({ invoice, customer, company: bgCompany })
    const text = generateInvoiceEmailText({ invoice, customer, company: bgCompany })
    expect(html).toContain('Bankgiro:')
    expect(html).toContain('123-4567')
    // 1042 + Luhn check digit 1 = 10421: the "extra digit" is the check digit.
    expect(html).toContain('OCR/Referens:')
    expect(html).toContain('10421')
    expect(html).not.toContain('Meddelande:')
    expect(text).toContain('Bankgiro: 123-4567')
    expect(text).toContain('OCR/Referens: 10421')
  })

  it('falls back to the invoice number as a plain message when the PDF prints no OCR', () => {
    // No bankgiro/plusgiro: the PDF has no OCR row, so the email must not
    // invent a reference the faktura does not carry.
    const html = generateInvoiceEmailHtml({ invoice, customer, company })
    expect(html).toContain('Meddelande:')
    expect(html).toContain('1042')
    expect(html).not.toContain('OCR/Referens:')
    expect(html).not.toContain('10421')

    // OCR switched off in settings: same fallback.
    const offCompany = makeCompanySettings({ ...company, bankgiro: '123-4567', invoice_show_ocr: false })
    expect(generateInvoiceEmailText({ invoice, customer, company: offCompany })).toContain('Meddelande: 1042')
  })

  it('hides a bankgiro the company chose not to print, and with it the OCR (nothing to pay it to)', () => {
    const hidden = makeCompanySettings({ ...company, bankgiro: '123-4567', invoice_show_bankgiro: false })
    const html = generateInvoiceEmailHtml({ invoice, customer, company: hidden })
    expect(html).not.toContain('Bankgiro:')
    // The PDF prints no OCR row without a printed giro, so the email falls
    // back to the invoice number as a plain message, like the PDF.
    expect(html).not.toContain('OCR/Referens:')
    expect(html).toContain('Meddelande:')
    expect(generateInvoiceEmailText({ invoice, customer, company: hidden })).toContain('Meddelande: 1042')
  })

  it('keeps the OCR when the bankgiro is hidden but a plusgiro prints', () => {
    const plusgiro = makeCompanySettings({
      ...company,
      bankgiro: '123-4567',
      invoice_show_bankgiro: false,
      plusgiro: '12 34 56-7',
    })
    const html = generateInvoiceEmailHtml({ invoice, customer, company: plusgiro })
    expect(html).not.toContain('Bankgiro:')
    expect(html).toContain('Plusgiro:')
    expect(html).toContain('OCR/Referens:')
    expect(html).not.toContain('Meddelande:')
  })

  it('never shows an OCR reference to an English-language customer', () => {
    const enCustomer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })
    const bgCompany = makeCompanySettings({ ...company, bankgiro: '123-4567' })
    const html = generateInvoiceEmailHtml({ invoice, customer: enCustomer, company: bgCompany })
    expect(html).toContain('Reference:')
    expect(html).toContain('1042')
    expect(html).not.toContain('10421')
  })
})

describe('"Svara direkt på det här mejlet" only when a Reply-To is set', () => {
  const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })

  it('prints the line when the message carries a reply address', () => {
    const data = { invoice: { ...invoice, payment_ore: 0 }, customer, company, replyTo: 'faktura@acme.se' }
    expect(generateInvoiceEmailHtml(data)).toContain('Svara direkt på det här mejlet')
    expect(generateInvoiceEmailText(data)).toContain('Svara direkt på det här mejlet')
    expect(generatePaymentConfirmationEmailHtml(data)).toContain('Svara direkt på det här mejlet')
    expect(generatePaymentConfirmationEmailText(data)).toContain('Svara direkt på det här mejlet')
  })

  it('drops the line when no reply address resolved (replies would hit the noreply sender)', () => {
    const data = { invoice: { ...invoice, payment_ore: 0 }, customer, company }
    expect(generateInvoiceEmailHtml(data)).not.toContain('Svara direkt')
    expect(generateInvoiceEmailText(data)).not.toContain('Svara direkt')
    expect(generatePaymentConfirmationEmailHtml(data)).not.toContain('Svara direkt')
    expect(generatePaymentConfirmationEmailText({ ...data, replyTo: null })).not.toContain('Svara direkt')
    // The sign-off block is still there.
    expect(generateInvoiceEmailText(data)).toContain('Med vänliga hälsningar,')
  })
})

describe('payment values are HTML-escaped in the email body', () => {
  it('never lets a payment setting inject markup', () => {
    const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', language: 'sv' })
    const hostile = makeCompanySettings({ ...company, bank_name: '<img src=x onerror=alert(1)>Bank & Co' })
    const html = generateInvoiceEmailHtml({ invoice, customer, company: hostile })
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;Bank &amp; Co')
    // The plain-text variant is not HTML and stays verbatim.
    expect(generateInvoiceEmailText({ invoice, customer, company: hostile })).toContain('Bank & Co')
  })
})

describe('greeting names are HTML-escaped', () => {
  const hostileCustomer = makeCustomer({ name: '<b>Evil</b> & Co AB', contact_person: null, language: 'sv' })

  it('escapes the stock greeting in the invoice email', () => {
    const html = generateInvoiceEmailHtml({ invoice, customer: hostileCustomer, company })
    expect(html).toContain('Hej &lt;b&gt;Evil&lt;/b&gt; &amp; Co AB,')
    expect(html).not.toContain('<b>Evil</b>')
  })

  it('escapes the {förnamn} placeholder inside a custom greeting', () => {
    const custom = makeCompanySettings({ ...company, invoice_email_texts: { sv: { greeting: 'Hejsan {förnamn}!' } } })
    const html = generateInvoiceEmailHtml({ invoice, customer: hostileCustomer, company: custom })
    expect(html).toContain('Hejsan &lt;b&gt;Evil&lt;/b&gt; &amp; Co AB!')
    expect(html).not.toContain('<b>Evil</b>')
  })

  it('escapes the greeting in the payment confirmation', () => {
    const html = generatePaymentConfirmationEmailHtml({ invoice: { ...invoice, payment_ore: 0 }, customer: hostileCustomer, company })
    expect(html).not.toContain('<b>Evil</b>')
  })
})

describe('payment rows are the PDF payment box rows (lib/invoices/payment-rows)', () => {
  const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })

  it('prints the bank and the account as one Bankkonto row', () => {
    const text = generateInvoiceEmailText({ invoice, customer, company })
    expect(text).toContain('Bankkonto: SEB, 5000-1234567')
    expect(text).not.toContain('Kontonummer:')
    expect(text).not.toContain('Bank: SEB')
  })

  it('prints no half account: clearing without account number is no row, like on the PDF', () => {
    const half = makeCompanySettings({ ...company, account_number: null, bankgiro: '123-4567' })
    const text = generateInvoiceEmailText({ invoice, customer, company: half })
    expect(text).not.toContain('Bankkonto:')
    expect(text).not.toContain('5000-')
  })

  it('keeps the payment link out of the rows: the email has its own button and line', () => {
    const linked = makeInvoice({ ...invoice, payment_link_url: 'https://pay.example.test/x' })
    const html = generateInvoiceEmailHtml({ invoice: linked, customer, company })
    expect(html.match(/Betala online/g)).toHaveLength(1)
    const text = generateInvoiceEmailText({ invoice: linked, customer, company })
    expect(text.match(/Betala online/g)).toHaveLength(1)
  })
})

describe('resend copy (crm#1339)', () => {
  const svCustomer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
  const enCustomer = makeCustomer({ name: 'Jane Doe', customer_type: 'individual', email: 'jane@example.com', language: 'en' })
  const copyOf = { sentAt: '2026-06-01T08:00:00.000Z' }

  it('marks the Swedish subject as a copy', () => {
    expect(generateInvoiceEmailSubject({ invoice, customer: svCustomer, company, copyOf })).toBe(
      'Kopia: Faktura 1042 från Acme AB',
    )
  })

  it('says in both variants when the original went out', () => {
    const data = { invoice, customer: svCustomer, company, copyOf }
    const notice = 'Det här är en kopia av faktura 1042 som skickades 2026-06-01.'
    expect(generateInvoiceEmailHtml(data)).toContain(notice)
    expect(generateInvoiceEmailText(data)).toContain(notice)
  })

  it('dates the original by the Swedish calendar day, not UTC', () => {
    const html = generateInvoiceEmailHtml({
      invoice,
      customer: svCustomer,
      company,
      copyOf: { sentAt: '2026-05-31T22:30:00.000Z' },
    })
    expect(html).toContain('som skickades 2026-06-01.')
  })

  it('leaves the date out when the original has none', () => {
    const html = generateInvoiceEmailHtml({ invoice, customer: svCustomer, company, copyOf: { sentAt: null } })
    expect(html).toContain('Det här är en kopia av faktura 1042.')
  })

  it('uses English for an English customer', () => {
    const data = { invoice, customer: enCustomer, company, copyOf }
    expect(generateInvoiceEmailSubject(data)).toBe('Copy: Invoice 1042 from Acme AB')
    expect(generateInvoiceEmailText(data)).toContain('This is a copy of invoice 1042, sent on 2026-06-01.')
  })

  it('prefixes the company\'s own subject text', () => {
    const customCompany = makeCompanySettings({
      company_name: 'Acme AB',
      invoice_email_texts: { sv: { subject: 'Er faktura {fakturanummer}' } },
    })
    expect(
      generateInvoiceEmailSubject({ invoice, customer: svCustomer, company: customCompany, copyOf }),
    ).toBe('Kopia: Er faktura 1042')
  })

  it('names a credit note as a kreditfaktura', () => {
    const creditInvoice = makeInvoice({ invoice_number: '1043', total: -5000, credited_invoice_id: 'inv-orig' })
    const data = { invoice: creditInvoice, customer: svCustomer, company, copyOf }
    expect(generateInvoiceEmailSubject(data)).toBe('Kopia: Kreditfaktura 1043 från Acme AB')
    expect(generateInvoiceEmailHtml(data)).toContain('Det här är en kopia av kreditfaktura 1043 som skickades 2026-06-01.')
  })

  it('adds nothing to an ordinary send', () => {
    const data = { invoice, customer: svCustomer, company }
    expect(generateInvoiceEmailSubject(data)).toBe('Faktura 1042 från Acme AB')
    expect(generateInvoiceEmailHtml(data)).not.toContain('kopia')
    expect(generateInvoiceEmailText(data)).not.toContain('kopia')
  })
})

describe('plain invoice email (invoice_email_simple)', () => {
  const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
  const simple = makeCompanySettings({
    ...company,
    bankgiro: '123-4567',
    invoice_email_simple: true,
    invoice_email_texts: { sv: { body: 'Se bifogad faktura.' } },
  })
  const data = { invoice, customer, company: simple, replyTo: 'faktura@example.se' }

  // What the customer reads: tags dropped, whitespace collapsed.
  const read = (html: string) =>
    html.replace(/<head>[\s\S]*<\/head>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

  it('is only the greeting, the message, the sign-off and the company details', () => {
    expect(read(generateInvoiceEmailHtml(data))).toBe(
      'Hej Erik, Se bifogad faktura. Med vänliga hälsningar, Acme AB Org.nr: 556677-8899 | VAT: SE556677889901 | Innehar F-skattsedel',
    )
    expect(generateInvoiceEmailText(data)).toBe(
      'Hej Erik,\n\nSe bifogad faktura.\n\nMed vänliga hälsningar,\nAcme AB\n\nOrg.nr: 556677-8899 | VAT: SE556677889901 | Innehar F-skattsedel\n',
    )
  })

  it('has one font, one text size and one text colour, and no table or heading', () => {
    const html = generateInvoiceEmailHtml(data)
    expect(html.match(/font-family:/g)).toHaveLength(1)
    expect(html.match(/font-size:/g)).toHaveLength(1)
    expect(html.match(/[^-]color:/g)).toHaveLength(1)
    expect(html).not.toMatch(/<table|<h1|<h2|text-align/)
  })

  it('keeps the subject and follows the customer language', () => {
    expect(generateInvoiceEmailSubject(data)).toBe('Faktura 1042 från Acme AB')
    const english = { ...data, customer: makeCustomer({ ...customer, language: 'en' }) }
    const html = generateInvoiceEmailHtml(english)
    expect(html).toContain('<html lang="en">')
    expect(read(html)).toContain('Hi Erik, Thank you for your business. Attached you will find your invoice. Kind regards, Acme AB')
  })

  it('keeps the pay-online button of an invoice with a payment link, with the link escaped', () => {
    const linked = { ...data, invoice: makeInvoice({ ...invoice, payment_link_url: 'https://pay.example.com/x?a=1&b="2"' }) }
    const html = generateInvoiceEmailHtml(linked)
    expect(html).toContain('href="https://pay.example.com/x?a=1&amp;b=&quot;2&quot;"')
    expect(html).toContain('Betala online')
    expect(generateInvoiceEmailText(linked)).toContain('Betala online: https://pay.example.com/x?a=1&b="2"')
  })

  it('never asks the customer of an Autogiro invoice to pay online', () => {
    const debited = {
      ...data,
      invoice: makeInvoice({ ...invoice, autogiro_payer_number: '556677', payment_link_url: 'https://pay.example.com/x' }),
    }
    for (const email of [generateInvoiceEmailHtml(debited), generateInvoiceEmailText(debited)]) {
      expect(email).not.toContain('Betala online')
      expect(email).not.toContain('pay.example.com')
    }
  })

  it('leaves out a sole trader\'s number when the company hides it from private customers', () => {
    const soleTrader = { ...simple, entity_type: 'enskild_firma' as const, org_number: '900101-1234', vat_registered: false, vat_number: null }
    const hidden = { ...data, company: makeCompanySettings({ ...soleTrader, invoice_show_org_number: false }) }
    const shown = { ...data, company: makeCompanySettings({ ...soleTrader, invoice_show_org_number: true }) }
    for (const generate of [generateInvoiceEmailHtml, generateInvoiceEmailText]) {
      expect(generate(shown)).toContain('900101-1234')
      expect(generate(hidden)).not.toContain('900101-1234')
    }
  })

  it('uses the text typed for this send, and escapes it', () => {
    const typed = { ...data, overrides: { body: 'Hej igen <b>du</b>\nRad 2' } }
    expect(generateInvoiceEmailHtml(typed)).toContain('Hej igen &lt;b&gt;du&lt;/b&gt;<br>Rad 2')
  })

  it('still says that a resend is a copy', () => {
    const copy = { ...data, copyOf: { sentAt: '2026-05-23T10:00:00Z' } }
    const notice = 'Det här är en kopia av faktura 1042 som skickades 2026-05-23.'
    expect(read(generateInvoiceEmailHtml(copy))).toContain(`Hej Erik, ${notice} Se bifogad faktura.`)
    expect(generateInvoiceEmailText(copy)).toContain(notice)
  })

  it('leaves credit notes, quotes, proformas and delivery notes as they are', () => {
    const full = makeCompanySettings({ ...simple, invoice_email_simple: false })
    const others = [
      makeInvoice({ ...invoice, credited_invoice_id: 'inv-orig' }),
      ...(['quote', 'proforma', 'delivery_note'] as const).map((document_type) => makeInvoice({ ...invoice, document_type })),
    ]
    for (const other of others) {
      expect(generateInvoiceEmailHtml({ ...data, invoice: other })).toBe(generateInvoiceEmailHtml({ ...data, invoice: other, company: full }))
      expect(generateInvoiceEmailText({ ...data, invoice: other })).toBe(generateInvoiceEmailText({ ...data, invoice: other, company: full }))
    }
  })

  it('sends the full email when the setting is off or not read yet', () => {
    for (const value of [false, undefined]) {
      const html = generateInvoiceEmailHtml({ ...data, company: makeCompanySettings({ ...simple, invoice_email_simple: value }) })
      expect(html).toContain('Betalningsinformation')
      expect(html).toContain('Att betala:')
    }
  })
})

describe('logo under the sign-off (invoice_email_show_logo)', () => {
  const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
  const shown = makeCompanySettings({ ...company, invoice_email_show_logo: true })
  const logo = { src: 'https://storage.example.com/logos/c1/logo-1.png', width: 160, height: 40 }
  const data = { invoice, customer, company: shown, replyTo: 'faktura@example.se', logo }
  const img = '<img src="https://storage.example.com/logos/c1/logo-1.png" width="160" height="40" alt="Acme AB"'

  it('draws the logo after the sign-off and the company name, before the company details', () => {
    for (const html of [
      generateInvoiceEmailHtml(data),
      generateInvoiceEmailHtml({ ...data, company: makeCompanySettings({ ...shown, invoice_email_simple: true }) }),
    ]) {
      expect(html).toContain(img)
      expect(html.indexOf('Med vänliga hälsningar,')).toBeLessThan(html.indexOf(img))
      expect(html.lastIndexOf('Acme AB<')).toBeLessThan(html.indexOf(img))
      expect(html.indexOf(img)).toBeLessThan(html.indexOf('Org.nr:'))
    }
  })

  it('draws it on every document the email sends', () => {
    const others: PrintedInvoice[] = [
      makeInvoice({ ...invoice, credited_invoice_id: 'inv-orig' }),
      ...(['quote', 'proforma', 'delivery_note'] as const).map((document_type) => makeInvoice({ ...invoice, document_type })),
      { ...invoice, document_type: 'order_confirmation' },
    ]
    for (const other of others) expect(generateInvoiceEmailHtml({ ...data, invoice: other })).toContain(img)
  })

  it('draws nothing while the setting is off or not read yet, or without a logo to show', () => {
    const without = generateInvoiceEmailHtml({ ...data, logo: undefined })
    expect(without).not.toContain('<img')
    expect(generateInvoiceEmailHtml({ ...data, logo: null })).toBe(without)
    for (const value of [false, undefined]) {
      const off = makeCompanySettings({ ...company, invoice_email_show_logo: value })
      expect(generateInvoiceEmailHtml({ ...data, company: off })).toBe(generateInvoiceEmailHtml({ ...data, company: off, logo: null }))
      expect(generateInvoiceEmailHtml({ ...data, company: off })).not.toContain('<img')
    }
  })

  it('escapes the address and leaves the text part as it is', () => {
    const odd = { ...data, logo: { ...logo, src: 'https://storage.example.com/logos/a"b&c.png' } }
    expect(generateInvoiceEmailHtml(odd)).toContain('src="https://storage.example.com/logos/a&quot;b&amp;c.png"')
    expect(generateInvoiceEmailText(data)).toBe(generateInvoiceEmailText({ ...data, logo: null }))
  })
})

describe('company name under a sign-off that already names it', () => {
  const customer = makeCustomer({ name: 'Erik Andersson', customer_type: 'individual', email: 'erik@example.se', language: 'sv' })
  const withSignoff = (signoff: string, extra: Partial<Parameters<typeof makeCompanySettings>[0]> = {}) => ({
    invoice,
    customer,
    company: makeCompanySettings({ ...company, invoice_email_texts: { sv: { signoff } }, ...extra }),
    replyTo: 'faktura@example.se',
  })
  const read = (html: string) =>
    html.replace(/<head>[\s\S]*<\/head>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const footer = (html: string) => read(html.slice(html.indexOf('<!-- Footer -->')))

  it('says the name once when the sign-off has it, typed or as {företag}', () => {
    for (const signoff of ['Hälsningar\nAnna Svensson\nAcme AB', 'Hälsningar\nAnna Svensson\n{företag}', 'Hälsningar, acme  ab']) {
      const data = withSignoff(signoff)
      expect(footer(generateInvoiceEmailHtml(data)).match(/acme\s+ab/gi)).toHaveLength(1)
      expect(generateInvoiceEmailHtml(data)).not.toContain('<strong')
      expect(generateInvoiceEmailText(data).match(/acme\s+ab/gi)).toHaveLength(2) // the heading line and the sign-off
      const simple = withSignoff(signoff, { invoice_email_simple: true })
      expect(read(generateInvoiceEmailHtml(simple)).match(/acme\s+ab/gi)).toHaveLength(1)
      expect(generateInvoiceEmailText(simple).match(/acme\s+ab/gi)).toHaveLength(1)
    }
  })

  it('still adds the name under a sign-off without it, or with it only inside a longer word', () => {
    for (const signoff of ['Hälsningar\nAnna Svensson', 'Hälsningar från Acme ABC Konsult']) {
      const data = withSignoff(signoff)
      expect(generateInvoiceEmailHtml(data)).toMatch(/<strong style="color: #[0-9a-f]{6};">Acme AB<\/strong>/)
      expect(generateInvoiceEmailText(data)).toContain(`${signoff}\nAcme AB\n`)
      const simple = withSignoff(signoff, { invoice_email_simple: true })
      expect(generateInvoiceEmailText(simple)).toContain(`${signoff}\nAcme AB\n`)
    }
  })

  it('does not count the name inside a mail or web address', () => {
    const single = { company_name: 'Acme' }
    for (const signoff of ['Hälsningar\nanna@acme.se', 'Hälsningar\nwww.acme.se']) {
      expect(generateInvoiceEmailText(withSignoff(signoff, single))).toContain(`${signoff}\nAcme\n`)
    }
    expect(generateInvoiceEmailText(withSignoff('Hälsningar från Acme.', single))).not.toContain('Acme.\nAcme\n')
  })

  it('matches a name with characters a pattern would read, and escapes it in the name line', () => {
    const named = { company_name: 'A&B (Sverige) C++ AB' }
    expect(generateInvoiceEmailText(withSignoff('Hälsningar\na&b (sverige) c++ ab', named))).not.toContain('\nA&B (Sverige) C++ AB\n')
    expect(generateInvoiceEmailText(withSignoff('Hälsningar\nA B Sverige', named))).toContain('\nA&B (Sverige) C++ AB\n')
    const html = generateInvoiceEmailHtml(withSignoff('Hälsningar', { company_name: '<b>A&B</b> AB' }))
    expect(html).toContain('&lt;b&gt;A&amp;B&lt;/b&gt; AB</strong>')
  })
})
