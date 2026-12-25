/**
 * The invoice editor's per-line Moms picker: rendered options vs the default.
 *
 * The bug this pins: the picker rendered getAvailableVatRates(), whose set for a
 * VAT-validated EU business or a non-EU business is a single locked 0%. A
 * Stockholm hotel could therefore not pick 12% for a hotel night sold to a
 * German company, even though that supply is taxed where it is performed
 * (ML 6 kap.) and carries Swedish VAT. Widening the DEFAULT instead would leave
 * a stale 25% line at 25% after switching to an EU customer: the opposite error.
 * So the two sets stay separate and are tested separately here.
 */
import { describe, it, expect } from 'vitest'
import { makeVatRegistration } from '@/tests/helpers'
import {
  FALLBACK_VAT_RATE,
  articleLineRate,
  lineArticleFacts,
  lineArticleType,
  planCustomerSwitchVatSnap,
  planRegistrationSnap,
  planVatPlanSnap,
  rateForArticlePick,
  rateForLineFactsChange,
  registrationVatRatePlan,
  resolveLineVatRates,
  resolveLineVatRatesFor,
  vatRateLabel,
} from '@/components/invoices/line-vat-rates'

const swedish = { customer_type: 'swedish_business' as const, vat_number_validated: false }
const euValidated = { customer_type: 'eu_business' as const, vat_number_validated: true }
const euUnvalidated = { customer_type: 'eu_business' as const, vat_number_validated: false }
const nonEu = { customer_type: 'non_eu_business' as const, vat_number_validated: false }

describe('resolveLineVatRates: rendered options', () => {
  it('offers four rates for a validated EU business, 0% first', () => {
    const plan = resolveLineVatRates(euValidated)
    expect(plan.options.map((o) => o.rate)).toEqual([0, 25, 12, 6])
    expect(plan.options[0].treatment).toBe('reverse_charge')
    // The picker must be usable: that was the whole failure.
    expect(plan.isPickerLocked).toBe(false)
  })

  it('offers four rates for a non-EU business, 0% (export) first', () => {
    const plan = resolveLineVatRates(nonEu)
    expect(plan.options.map((o) => o.rate)).toEqual([0, 25, 12, 6])
    expect(plan.options[0].treatment).toBe('export')
    expect(plan.isPickerLocked).toBe(false)
  })

  it('offers the unchanged domestic set for a Swedish customer', () => {
    const plan = resolveLineVatRates(swedish)
    expect(plan.options.map((o) => o.rate)).toEqual([25, 12, 6, 0])
    expect(plan.isPickerLocked).toBe(false)
  })

  it('renders nothing before a customer is picked', () => {
    expect(resolveLineVatRates(null).options).toEqual([])
    expect(resolveLineVatRates(null).isPickerLocked).toBe(false)
  })
})

describe('resolveLineVatRates: the default', () => {
  it('keeps 0% as the default for a foreign business customer', () => {
    expect(resolveLineVatRates(euValidated).defaultRate).toBe(0)
    expect(resolveLineVatRates(nonEu).defaultRate).toBe(0)
    expect(resolveLineVatRates(euValidated).hasSingleDefault).toBe(true)
    expect(resolveLineVatRates(nonEu).hasSingleDefault).toBe(true)
  })

  it('keeps 25% as the default domestically and for an unvalidated EU business', () => {
    expect(resolveLineVatRates(swedish).defaultRate).toBe(25)
    expect(resolveLineVatRates(euUnvalidated).defaultRate).toBe(25)
    expect(resolveLineVatRates(swedish).hasSingleDefault).toBe(false)
    expect(resolveLineVatRates(euUnvalidated).hasSingleDefault).toBe(false)
  })

  it('falls back to 25% before a customer is picked (matches the empty form)', () => {
    expect(resolveLineVatRates(null).defaultRate).toBe(FALLBACK_VAT_RATE)
    expect(FALLBACK_VAT_RATE).toBe(25)
  })

  it('never lets the default follow the widened option list', () => {
    // Regression guard: if the default were ever read off `options`, a foreign
    // business customer would start booking 25% by itself.
    for (const customer of [euValidated, nonEu]) {
      const plan = resolveLineVatRates(customer)
      expect(plan.defaultRates).toHaveLength(1)
      expect(plan.defaultRate).toBe(0)
      expect(plan.options.length).toBeGreaterThan(plan.defaultRates.length)
    }
  })

  it('only adopts an article rate that is in the DEFAULT set', () => {
    // The editor gates article-rate adoption on hasSingleDefault + defaultRates:
    // an article's stored rate is its domestic rate, so adopting 25% from the
    // article would silently put Swedish VAT on a reverse-charge invoice.
    const domestic = resolveLineVatRates(swedish)
    expect(domestic.hasSingleDefault).toBe(false)
    expect(domestic.defaultRates.some((r) => r.rate === 12)).toBe(true)

    const foreign = resolveLineVatRates(euValidated)
    expect(foreign.hasSingleDefault).toBe(true)
    expect(foreign.defaultRates.some((r) => r.rate === 12)).toBe(false)
  })
})

describe('planCustomerSwitchVatSnap', () => {
  it('moves lines still on the old default onto the new one', () => {
    // Swedish → validated EU business: inherited 25% must not survive as
    // Swedish VAT on what is now a reverse-charge invoice.
    const snaps = planCustomerSwitchVatSnap({
      items: [{ vat_rate: 25 }, { vat_rate: 25 }],
      previousDefaultRate: 25,
      nextDefaultRate: 0,
    })
    expect(snaps).toEqual([
      { index: 0, rate: 0 },
      { index: 1, rate: 0 },
    ])
  })

  it('leaves a deliberate 12% hotel line alone', () => {
    // The line the Stockholm hotel explicitly set to 12% survives the switch:
    // it is lawful (taxed where performed) and the user chose it. The inherited
    // 25% line next to it still follows the new customer.
    const snaps = planCustomerSwitchVatSnap({
      items: [{ vat_rate: 12 }, { vat_rate: 25 }],
      previousDefaultRate: 25,
      nextDefaultRate: 0,
    })
    expect(snaps).toEqual([{ index: 1, rate: 0 }])
  })

  it('moves an inherited 0% onto the domestic default in the reverse direction', () => {
    // EU → Swedish customer. The old code snapped only when the NEW customer
    // forced a single rate, so 0% lines silently survived onto a domestic
    // invoice and under-charged VAT.
    const snaps = planCustomerSwitchVatSnap({
      items: [{ vat_rate: 0 }],
      previousDefaultRate: 0,
      nextDefaultRate: 25,
    })
    expect(snaps).toEqual([{ index: 0, rate: 25 }])
  })

  it('treats a line with no rate as inherited', () => {
    const snaps = planCustomerSwitchVatSnap({
      items: [{}, { vat_rate: null }],
      previousDefaultRate: 25,
      nextDefaultRate: 0,
    })
    expect(snaps).toEqual([
      { index: 0, rate: 0 },
      { index: 1, rate: 0 },
    ])
  })

  it('never touches free-text rows', () => {
    const snaps = planCustomerSwitchVatSnap({
      items: [{ line_type: 'text', vat_rate: 0 }, { line_type: 'product', vat_rate: 0 }],
      previousDefaultRate: 0,
      nextDefaultRate: 25,
    })
    expect(snaps).toEqual([{ index: 1, rate: 25 }])
  })

  it('does nothing when both customers share a default', () => {
    // e.g. Swedish → another Swedish customer, or EU → non-EU (both 0%).
    expect(
      planCustomerSwitchVatSnap({
        items: [{ vat_rate: 12 }, { vat_rate: 25 }],
        previousDefaultRate: 25,
        nextDefaultRate: 25,
      }),
    ).toEqual([])
  })
})

// crm#1007: the invoice states omvänd betalningsskyldighet for construction
// services (the editor checkbox). Only 0 % is lawful under it, and only for a
// Swedish business whose Swedish VAT number the invoice can print.
const DOMESTIC_RC = { vat_treatment: 'reverse_charge_domestic' as const, delivery_country: null, vat_registration_id: null }
const swedishWithVatNumber = { ...swedish, vat_number: 'SE556677889901' }

describe('resolveLineVatRates: the invoice states domestic reverse charge (crm#1007)', () => {
  it('locks the picker to 0 % for a Swedish business with a Swedish VAT number', () => {
    const plan = resolveLineVatRates(swedishWithVatNumber, DOMESTIC_RC)
    expect(plan.options.map((o) => o.rate)).toEqual([0])
    expect(plan.options[0].treatment).toBe('reverse_charge_domestic')
    expect(plan.defaultRate).toBe(0)
    expect(plan.hasSingleDefault).toBe(true)
    expect(plan.isPickerLocked).toBe(true)
  })

  it("keeps the customer's plan while the customer has no Swedish VAT number, as the server would", () => {
    expect(resolveLineVatRates(swedish, DOMESTIC_RC)).toEqual(resolveLineVatRates(swedish))
    expect(resolveLineVatRates({ ...swedish, vat_number: 'DE123456789' }, DOMESTIC_RC)).toEqual(
      resolveLineVatRates(swedish),
    )
  })

  it("keeps the customer's plan for a customer the treatment can never apply to", () => {
    expect(resolveLineVatRates(euValidated, DOMESTIC_RC)).toEqual(resolveLineVatRates(euValidated))
    expect(resolveLineVatRates({ customer_type: 'individual' }, DOMESTIC_RC)).toEqual(
      resolveLineVatRates({ customer_type: 'individual' }),
    )
  })

  it('is the plain customer plan without an override', () => {
    expect(resolveLineVatRates(swedishWithVatNumber, null)).toEqual(resolveLineVatRates(swedishWithVatNumber))
  })
})

describe('planVatPlanSnap', () => {
  const rcPlan = resolveLineVatRates(swedishWithVatNumber, DOMESTIC_RC)
  const domesticPlan = resolveLineVatRates(swedishWithVatNumber)

  it('moves every priced line onto 0 % when the plan is locked to it, deliberate rates included', () => {
    const snaps = planVatPlanSnap({
      items: [
        { vat_rate: 25 },
        { vat_rate: 12 },
        { vat_rate: 0 },
        { line_type: 'text', vat_rate: 25 },
        { vat_rate: undefined },
      ],
      previousDefaultRate: 25,
      next: rcPlan,
    })
    expect(snaps).toEqual([
      { index: 0, rate: 0 },
      { index: 1, rate: 0 },
      { index: 4, rate: 0 },
    ])
  })

  it('moves the 0 % lines back to the customer default when the plan unlocks', () => {
    const snaps = planVatPlanSnap({
      items: [{ vat_rate: 0 }, { vat_rate: 0 }, { line_type: 'text', vat_rate: 0 }],
      previousDefaultRate: 0,
      next: domesticPlan,
    })
    expect(snaps).toEqual([
      { index: 0, rate: 25 },
      { index: 1, rate: 25 },
    ])
  })

  it('is planCustomerSwitchVatSnap for an unlocked plan', () => {
    const items = [{ vat_rate: 25 }, { vat_rate: 12 }]
    expect(planVatPlanSnap({ items, previousDefaultRate: 25, next: resolveLineVatRates(euValidated) })).toEqual(
      planCustomerSwitchVatSnap({ items, previousDefaultRate: 25, nextDefaultRate: 0 }),
    )
  })
})

describe('an invoice under a VAT registration in another country', () => {
  const NL = makeVatRegistration()
  const local = registrationVatRatePlan({ registration: NL, purpose: 'sales_local' })
  const buyerOwes = registrationVatRatePlan({ registration: NL, purpose: 'sales_reverse_charge' })
  const swedishPlan = resolveLineVatRates(swedishWithVatNumber)

  it("offers the country's rates and starts from the highest, or is locked to 0 % for a sale without VAT", () => {
    expect(local.options.map((option) => option.rate)).toEqual([21, 9])
    expect(local).toMatchObject({ defaultRate: 21, isPickerLocked: false, hasSingleDefault: true, servicesAbroad: false })
    expect(buyerOwes.options.map((option) => option.rate)).toEqual([0])
    expect(buyerOwes).toMatchObject({ defaultRate: 0, isPickerLocked: true })
  })

  it('writes a rate with a decimal as the reader does', () => {
    const french = registrationVatRatePlan({ registration: { ...NL, country: 'FR', rates: [20, 5.5] }, purpose: 'sales_local' })
    expect(french.options.map((option) => vatRateLabel(option, 'sv'))).toEqual(['20%', '5,5%'])
    expect(french.options.map((option) => vatRateLabel(option, 'en'))).toEqual(['20%', '5.5%'])
  })

  it('an article never brings its Swedish rate, also where the country has the same figure', () => {
    const belgian = registrationVatRatePlan({
      registration: { ...NL, country: 'BE', rates: [21, 12, 6] },
      purpose: 'sales_local',
    })
    expect(belgian.defaultRates.map((option) => option.rate)).toEqual([21])
  })

  it('moves the lines on the old default, and every line on a rate the country does not have', () => {
    const items = [{ vat_rate: 25 }, { vat_rate: 12 }, { line_type: 'text' as const, vat_rate: 25 }, { vat_rate: undefined }]
    expect(planRegistrationSnap({ items, previous: swedishPlan, next: local })).toEqual([
      { index: 0, rate: 21 },
      { index: 3, rate: 21 },
      { index: 1, rate: 21 },
    ])
  })

  it('keeps a chosen rate the next country has too, and moves everything to 0 % and back', () => {
    const items = [{ vat_rate: 9 }, { vat_rate: 21 }]
    const nine = registrationVatRatePlan({ registration: { ...NL, rates: [19, 9] }, purpose: 'sales_local' })
    expect(planRegistrationSnap({ items, previous: local, next: nine })).toEqual([{ index: 1, rate: 19 }])
    expect(planRegistrationSnap({ items, previous: local, next: buyerOwes })).toEqual([
      { index: 0, rate: 0 },
      { index: 1, rate: 0 },
    ])
    expect(planRegistrationSnap({ items: [{ vat_rate: 0 }], previous: buyerOwes, next: swedishPlan })).toEqual([{ index: 0, rate: 25 }])
  })
})

// The "Swedish VAT to a foreign business" sentence moved to
// explainVatTreatment() (lib/invoices/__tests__/vat-rules.test.ts).

describe('services supplied abroad (ML 6 kap. 58-59 §§): goods and ROT/RUT lines keep the domestic plan', () => {
  const abroad = {
    customer_type: 'individual' as const,
    vat_number_validated: false,
    country: 'US',
    services_supplied_abroad: true,
  }

  it('marks the customer plan as the services one, 0 % by default', () => {
    const plan = resolveLineVatRates(abroad)
    expect(plan.servicesAbroad).toBe(true)
    expect(plan.defaultRate).toBe(0)
    expect(resolveLineVatRates(swedish).servicesAbroad).toBe(false)
  })

  it('gives a service line the customer plan and a goods or ROT/RUT line the domestic one', () => {
    expect(resolveLineVatRatesFor(abroad, null, {}).defaultRate).toBe(0)
    expect(resolveLineVatRatesFor(abroad, null, { article_type: 'tjanst' }).defaultRate).toBe(0)
    const goods = resolveLineVatRatesFor(abroad, null, { article_type: 'vara' })
    expect(goods.defaultRate).toBe(25)
    expect(goods.hasSingleDefault).toBe(false)
    expect(goods.defaultRates.map((r) => r.rate)).toEqual([25, 12, 6, 0])
    expect(resolveLineVatRatesFor(abroad, null, { deduction_type: 'rut' }).defaultRate).toBe(25)
    // Any other customer: the same plan on every line.
    expect(resolveLineVatRatesFor(swedish, null, { article_type: 'vara' })).toEqual(resolveLineVatRates(swedish))
  })

  it('leaves goods and ROT/RUT lines on their rate when the switch goes to such a customer', () => {
    const snaps = planVatPlanSnap({
      items: [
        { vat_rate: 25 },
        { vat_rate: 25, article_type: 'vara' },
        { vat_rate: 25, deduction_type: 'rot' },
        { vat_rate: 25, article_type: 'tjanst' },
      ],
      previousDefaultRate: 25,
      next: resolveLineVatRates(abroad),
    })
    expect(snaps).toEqual([
      { index: 0, rate: 0 },
      { index: 3, rate: 0 },
    ])
  })

  it('moves every line still on the services default back when the switch leaves', () => {
    const snaps = planVatPlanSnap({
      items: [{ vat_rate: 0 }, { vat_rate: 25, article_type: 'vara' }],
      previousDefaultRate: 0,
      previous: resolveLineVatRates(abroad),
      next: resolveLineVatRates(swedish),
    })
    expect(snaps).toEqual([{ index: 0, rate: 25 }])
  })

  it('moves a goods or ROT/RUT line from 0 % to 25 % on a switch from a business outside the EU', () => {
    const exportBusiness = { customer_type: 'non_eu_business' as const, vat_number_validated: false, country: 'US' }
    const snaps = planVatPlanSnap({
      items: [
        { vat_rate: 0 },
        { vat_rate: 0, article_type: 'vara' },
        { vat_rate: 0, deduction_type: 'rut' },
        { vat_rate: 12, article_type: 'vara' },
      ],
      previousDefaultRate: 0,
      previous: resolveLineVatRates(exportBusiness),
      next: resolveLineVatRates(abroad),
    })
    // The service stays on 0 %, a rate the user chose stays too.
    expect(snaps).toEqual([
      { index: 1, rate: 25 },
      { index: 2, rate: 25 },
    ])
  })

  it('picks an article onto a line by the line plan, both ways', () => {
    const pick = (before: object, article: object) =>
      rateForArticlePick({ customer: abroad, override: null, before, article })
    // A service line on 0 % gets a goods article: the article's own rate.
    expect(pick({ vat_rate: 0 }, { article_type: 'vara', vat_rate: 12 })).toBe(12)
    // A goods article without a usable rate: the domestic default.
    expect(pick({ vat_rate: 0 }, { article_type: 'vara', vat_rate: null })).toBe(25)
    // A goods line on 25 % swapped to a service article: back to 0 %.
    expect(pick({ article_type: 'vara', vat_rate: 25 }, { article_type: 'tjanst', vat_rate: 25 })).toBe(0)
    // A goods line on its article's 12 % is not on the default: the rate stays.
    expect(pick({ article_type: 'vara', vat_rate: 12 }, { article_type: 'tjanst', vat_rate: 25 })).toBeNull()
    // A service swapped to another service: nothing to change.
    expect(pick({ vat_rate: 0 }, { article_type: 'tjanst', vat_rate: 25 })).toBeNull()
    // Any other customer: the article's rate when it is a default, as before.
    expect(rateForArticlePick({ customer: swedish, override: null, before: { vat_rate: 25 }, article: { article_type: 'vara', vat_rate: 6 } })).toBe(6)
    expect(rateForArticlePick({ customer: swedish, override: null, before: { vat_rate: 25 }, article: { article_type: 'tjanst', vat_rate: null } })).toBeNull()
  })

  it('counts a line whose article the list does not hold as goods, so a switch moves it off 0 %', () => {
    const held = [{ id: 'service', type: 'tjanst' as const }]
    expect(lineArticleType(null, held)).toBeNull()
    expect(lineArticleType('service', held)).toBe('tjanst')
    // An inactive article is not in the list the forms load.
    expect(lineArticleType('inactive-goods', held)).toBe('vara')

    const exportBusiness = { customer_type: 'non_eu_business' as const, vat_number_validated: false, country: 'US' }
    const snaps = planCustomerSwitchVatSnap({
      items: [
        { vat_rate: 0, article_type: lineArticleType('service', held) },
        { vat_rate: 0, article_type: lineArticleType('inactive-goods', held) },
      ],
      previousDefaultRate: 0,
      nextDefaultRate: 0,
      previous: resolveLineVatRates(exportBusiness),
      next: resolveLineVatRates(abroad),
    })
    expect(snaps).toEqual([{ index: 1, rate: 25 }])
  })

  it('leaves no service line on 0 % when the customer is switched from services supplied abroad to a Swedish one', () => {
    const snapsTo = (next: Parameters<typeof resolveLineVatRates>[0]) =>
      planCustomerSwitchVatSnap({
        items: [
          // A copied service line before the article list has loaded: counted as goods.
          { vat_rate: 0, ...lineArticleFacts('service', []) },
          { vat_rate: 0, ...lineArticleFacts('service', [{ id: 'service', type: 'tjanst' }]) },
          // 0 % on a goods line the list holds, or a rate that is neither default, was chosen: it stays.
          { vat_rate: 0, ...lineArticleFacts('goods', [{ id: 'goods', type: 'vara' }]) },
          { vat_rate: 12, ...lineArticleFacts('service', []) },
        ],
        previousDefaultRate: 0,
        nextDefaultRate: resolveLineVatRates(next).defaultRate,
        previous: resolveLineVatRates(abroad),
        next: resolveLineVatRates(next),
      })
    expect(snapsTo(swedish)).toEqual([
      { index: 0, rate: 25 },
      { index: 1, rate: 25 },
    ])
    // Already on the new customer's 0 %, or still services supplied abroad: nothing moves.
    expect(snapsTo({ customer_type: 'non_eu_business', vat_number_validated: false, country: 'US' })).toEqual([])
    expect(snapsTo(abroad)).toEqual([])
  })

  it('moves a service line with a ROT/RUT deduction to 25 % and back when the deduction is removed', () => {
    const change = (before: object, after: object, customer: Parameters<typeof resolveLineVatRates>[0] = abroad) =>
      rateForLineFactsChange({ customer, override: null, before, after })
    // Adding RUT to a service line on 0 %: the domestic default.
    expect(change({ vat_rate: 0 }, { deduction_type: 'rut' })).toBe(25)
    // Removing it again: back to the services' 0 %.
    expect(change({ deduction_type: 'rut', vat_rate: 25 }, { deduction_type: null })).toBe(0)
    // A rate the user chose stays, both ways.
    expect(change({ deduction_type: 'rut', vat_rate: 12 }, { deduction_type: null })).toBeNull()
    expect(change({ vat_rate: 12 }, { deduction_type: 'rot' })).toBeNull()
    // ROT to RUT, or a goods line: the same default, nothing moves.
    expect(change({ deduction_type: 'rot', vat_rate: 25 }, { deduction_type: 'rut' })).toBeNull()
    expect(change({ article_type: 'vara', vat_rate: 25 }, { article_type: 'vara', deduction_type: 'rot' })).toBeNull()
    // Any other customer: one default, nothing moves.
    expect(change({ deduction_type: 'rut', vat_rate: 25 }, { deduction_type: null }, swedish)).toBeNull()
  })

  it("starts a new article line on the line plan's rate", () => {
    expect(articleLineRate(abroad, null, { article_type: 'vara', vat_rate: 12 })).toBe(12)
    expect(articleLineRate(abroad, null, { article_type: 'tjanst', vat_rate: 25 })).toBe(0)
    expect(articleLineRate(abroad, null, { article_type: 'vara', vat_rate: null })).toBe(25)
    expect(articleLineRate(swedish, null, { article_type: 'tjanst', vat_rate: 12 })).toBe(12)
  })
})
