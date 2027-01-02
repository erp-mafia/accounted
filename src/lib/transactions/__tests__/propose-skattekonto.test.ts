import { describe, it, expect } from 'vitest'
import { leadWithSkattekonto } from '../propose'
import { buildCounterpartySuggestion, getSuggestedTemplates, rowProposal } from '../category-suggestions'
import { booksWithoutReview } from '../direct-booking'
import { accountProposal, proposalFromTemplate } from '@/lib/bookkeeping/proposal'
import { getTemplateById } from '@/lib/bookkeeping/booking-templates'
import { makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'

/**
 * crm#1275: a payment to Skatteverket was offered 5890 with 25 % moms (a
 * template learned from a booking undone two seconds later) above the
 * catalog's preliminary tax (2518), which itself ranked above 1630. The bank line only ever
 * touches the skattekonto (swedish-daily-bookkeeping, skattekonto-and-owner.md
 * §1.1), so that proposal now leads.
 */
const SKV_TEXT = 'SKATTEVERKET     BG 0000050501055 Bg-bet. via internet'
const skvPayment = (amount = -12225) =>
  makeTransaction({ amount, merchant_name: null, description: SKV_TEXT, original_description: SKV_TEXT })

const learnedTravel = buildCounterpartySuggestion(
  makeCategorizationTemplate({ counterparty_name: 'skatteverket bg bgbet via internet', debit_account: '5890', occurrence_count: 2 }),
  0.45,
)

describe('leadWithSkattekonto', () => {
  it("leads a payment only the company's own OCR names, and no other row with such a number", () => {
    const text = 'OCR 1655446688087'
    const tx = makeTransaction({ amount: -12225, merchant_name: null, description: text, original_description: text })
    const led = leadWithSkattekonto([learnedTravel], tx, { ownOcr: '1655446688087' })
    expect(led.map((p) => p.template_id)).toEqual(['financial_tax_account', learnedTravel.template_id])
    const list = [learnedTravel]
    expect(leadWithSkattekonto(list, tx, { ownOcr: '1655771133592' })).toBe(list)
    expect(leadWithSkattekonto(list, tx, { ownOcr: null })).toBe(list)
  })

  it('puts Insättning skattekonto first where the catalog ranked preliminary tax first', async () => {
    const tx = skvPayment()
    const catalog = await getSuggestedTemplates(tx, 'aktiebolag')
    expect(catalog[0].debit_account).toBe('2518')

    const led = leadWithSkattekonto(catalog, tx, { ownOcr: null })

    expect(led[0]).toMatchObject({ template_id: 'financial_tax_account', source: 'catalog', debit_account: '1630', vat_treatment: null })
    expect(led.filter((p) => p.template_id === 'financial_tax_account')).toHaveLength(1)
    expect(led.map((p) => p.debit_account)).toContain('2518')
    expect(rowProposal(led)?.template_id).toBe('financial_tax_account')
  })

  it('always goes to a review: the catalog never books on its own', () => {
    const [lead] = leadWithSkattekonto([], skvPayment(), { ownOcr: null })
    expect(booksWithoutReview(lead)).toBe(false)
  })

  it('moves a learned counterpart and the assistant below it', () => {
    const assistant = accountProposal({
      id: 'assistant:t1', source: 'assistant', account: '2510', label: 'Skatteskulder', category: 'expense_other', vat_treatment: 'exempt', amount: -12225, confidence: 0.9,
    })

    const led = leadWithSkattekonto([learnedTravel, assistant], skvPayment(), { ownOcr: null })

    expect(led.map((p) => p.template_id)).toEqual(['financial_tax_account', learnedTravel.template_id, 'assistant:t1'])
  })

  it('keeps a rule of the company\'s own on the skattekonto in front, and booking on its own', () => {
    const tmpl = getTemplateById('financial_tax_account')!
    const ownRule = { ...proposalFromTemplate(tmpl, 'rule', 0.9), rule_own: true, rule_requires_review: false }

    const led = leadWithSkattekonto([learnedTravel, ownRule], skvPayment(), { ownOcr: null })

    expect(led[0]).toBe(ownRule)
    expect(booksWithoutReview(led[0])).toBe(true)
    expect(led).toHaveLength(2)
  })

  it('leaves other rows and money in from Skatteverket as they were', () => {
    const list = [learnedTravel]
    expect(leadWithSkattekonto(list, makeTransaction({ merchant_name: 'Telia Sverige AB', amount: -500 }), { ownOcr: null })).toBe(list)
    expect(leadWithSkattekonto(list, skvPayment(4500), { ownOcr: null })).toBe(list)
  })
})

describe('a skattekonto kept outside the books', () => {
  it('offers no catalog template that books the skattekonto account', async () => {
    const tx = skvPayment()
    const kept = await getSuggestedTemplates(tx, 'enskild_firma')
    const outside = await getSuggestedTemplates(tx, 'enskild_firma', undefined, { skattekontoInBooks: false })

    expect(kept.some((p) => p.debit_account === '1630' || p.credit_account === '1630')).toBe(true)
    expect(outside.some((p) => p.debit_account === '1630' || p.credit_account === '1630')).toBe(false)
  })

  it('leads with nothing for a payment to Skatteverket, and takes the catalog skattekonto proposal off', () => {
    const tmpl = getTemplateById('financial_tax_account')!
    const catalogLead = proposalFromTemplate(tmpl, 'catalog', 0.9)

    expect(leadWithSkattekonto([], skvPayment(), { inBooks: false, ownOcr: null })).toEqual([])
    expect(leadWithSkattekonto([learnedTravel, catalogLead], skvPayment(), { inBooks: false, ownOcr: null })).toEqual([learnedTravel])
  })
})

describe('one click on a payment to the own skattekonto', () => {
  // A made-up OCR with a valid check digit; no company's.
  const OWN = '1655560000010'
  const lead = (tx: Parameters<typeof leadWithSkattekonto>[1], provingOcr: string | null) =>
    leadWithSkattekonto([], tx, { ownOcr: provingOcr, provingOcr })[0]
  const toSkattekonto = (description: string, counterparty_account = '5050-1055') =>
    makeTransaction({ amount: -35, description, counterparty_account })

  it('books a row with the own OCR without a review', () => {
    const proposal = lead(toSkattekonto(OWN), OWN)
    expect(proposal).toMatchObject({ template_id: 'financial_tax_account', own_skattekonto_ocr: true })
    expect(booksWithoutReview(proposal)).toBe(true)
  })

  it('reviews a payment the bankgiro or the name alone points out: it may be someone else\'s skattekonto', () => {
    expect(booksWithoutReview(lead(toSkattekonto('1655560000026'), OWN))).toBe(false)
    expect(booksWithoutReview(lead(skvPayment(), OWN))).toBe(false)
    expect(booksWithoutReview(lead(toSkattekonto(OWN), null))).toBe(false)
  })

  it('reviews a row whose receiver the bank does not name, whatever its text says', () => {
    for (const description of [OWN, `BG 123-4566 OCR ${OWN}`, `SKATTEVERKET BG 5050-1055 ${OWN}`]) {
      const tx = makeTransaction({ amount: -35, description, counterparty_account: null })
      expect(booksWithoutReview(lead(tx, OWN))).toBe(false)
    }
  })

  it('reviews a row whose own OCR went to another bankgiro', () => {
    const tx = makeTransaction({ amount: -35, description: `SKATTEVERKET ${OWN}`, counterparty_account: '123-4566' })
    expect(booksWithoutReview(lead(tx, OWN))).toBe(false)
  })
})
