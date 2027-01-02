import { describe, expect, it, vi } from 'vitest'
vi.mock('server-only', () => ({}))
import { PDFDocument } from 'pdf-lib'
import { buildPaymentDetailsPdf, paymentDetailLines, type PaymentDetailsInput } from '../payment-details-pdf'

const input = (over: Partial<PaymentDetailsInput> = {}): PaymentDetailsInput => ({
  row: { date: '2026-12-15', amount: -52345, description: '40012345678' },
  payment: { recipientName: 'EXEMPEL MYNDIGHET', recipientAccount: '999-0003', recipientAccountType: 'BankGiroNumber', message: '40012345678', executionDate: '2026-12-14', transferMethod: 'BankGiro' },
  facts: [{ label: 'Bankgironummer', text: '999-0003' }, { label: 'Transaktionsdatum', text: '15 dec. 2026' }],
  readAt: '2026-12-16T00:10:00.000Z',
  ...over,
})

async function receipt(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage()
  return Buffer.from(await doc.save())
}

describe('the Northmill payment underlag', () => {
  it('says who was paid, on which giro, with which message and when, in the bank\'s words', () => {
    expect(paymentDetailLines(input())).toEqual([
      ['Bokföringsdag på kontot', '2026-12-15'],
      ['Belopp', expect.stringMatching(/^[−-]52\s345,00 kr$/)],
      ['Bankens text', '40012345678'],
      ['Mottagare', 'EXEMPEL MYNDIGHET'],
      ['Mottagarens konto', '999-0003 (bankgiro)'],
      ['Meddelande / OCR', '40012345678'],
      ['Utförd', '2026-12-14'],
      ['Betalsätt', 'Bankgirobetalning'],
      ['Bankgironummer', '999-0003'],
      ['Transaktionsdatum', '15 dec. 2026'],
    ])
  })

  it('without a payment from the list, shows only the row and the detail view', () => {
    expect(paymentDetailLines(input({ payment: null })).map(([label]) => label)).toEqual(['Bokföringsdag på kontot', 'Belopp', 'Bankens text', 'Bankgironummer', 'Transaktionsdatum'])
  })

  it('is the details page followed by every page of the bank\'s receipt', async () => {
    const pdf = await buildPaymentDetailsPdf(input({ row: { date: '2026-12-15', amount: -1, description: 'Åäö − “quotes” 漢' } }), await receipt(2))
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(3)
  })
})
