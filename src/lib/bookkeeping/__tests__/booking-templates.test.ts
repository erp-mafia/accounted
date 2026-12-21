import { describe, it, expect } from 'vitest'
import { makeTransaction } from '@/tests/helpers'
import type { EntityType, Transaction } from '@/types'
import {
  BOOKING_TEMPLATES,
  getTemplateById,
  searchTemplates,
  findMatchingTemplates,
  buildMappingResultFromTemplate,
  getCommonTemplates,
  getAdvancedTemplates,
  validateTemplateForEntity,
  stripBankNoise,
  type BookingTemplate,
  templateAppliesToForm,
} from '../booking-templates'
import { applySettlementAccount } from '../mapping-engine'
import { reconcileRcBasisWithCostLines } from '../rc-basis-reconcile'
import { chartVatTreatmentsOf } from '../vat-entries'
import { getCategoryAccountMapping } from '../category-mapping'
import { ACCOUNT_RUTA } from '@/lib/reports/vat-declaration'
import { resolveVatTreatmentRuta } from '@/lib/vat/account-vat-treatment'
import { isEuMemberCountry } from '@/lib/vat/eu-countries'
import { DIRECTORY_SEED } from '@/lib/parties/resolver/directory-seed'
import { matchSeedText } from '@/lib/parties/resolver/directory'

// ============================================================
// Template Data Integrity
// ============================================================

describe('BOOKING_TEMPLATES data integrity', () => {
  it('has exactly 87 templates', () => {
    expect(BOOKING_TEMPLATES).toHaveLength(87)
  })

  it('scopes templates to legal forms through templateAppliesToForm', () => {
    const forForm = (entityType: EntityType) =>
      BOOKING_TEMPLATES.filter((t) => templateAppliesToForm(t, entityType)).map((t) => t.id)

    // Payroll postings do not depend on the form: an ekonomisk förening's
    // workers are employees, exactly as in an aktiebolag.
    for (const id of ['personnel_salary', 'personnel_employer_tax', 'personnel_preliminary_tax', 'insurance_pension_ab']) {
      expect(forForm('aktiebolag'), id).toContain(id)
      expect(forForm('ekonomisk_forening'), id).toContain(id)
      expect(forForm('enskild_firma'), id).not.toContain(id)
    }
    // Share capital, aktieägartillskott and utdelning stay with the aktiebolag.
    for (const id of ['share_capital_deposit', 'shareholder_contribution', 'dividend_paid', 'shareholder_loan_received']) {
      expect(forForm('ekonomisk_forening'), id).not.toContain(id)
    }
    // Member capital (EFL 10-11 kap.) exists only for the ekonomisk förening.
    for (const id of ['member_contribution_received', 'debenture_contribution_received', 'membership_fee_received']) {
      expect(forForm('ekonomisk_forening'), id).toContain(id)
      expect(forForm('aktiebolag'), id).not.toContain(id)
      expect(forForm('ideell_forening'), id).not.toContain(id)
    }
  })

  it('books member capital to bundet eget kapital, never to revenue (ÅRL 3 kap. 10 b §)', () => {
    expect(getTemplateById('member_contribution_received')).toMatchObject({
      debit_account: '1930',
      credit_account: '2083',
      vat_treatment: null,
      requires_review: true,
    })
    expect(getTemplateById('debenture_contribution_received')).toMatchObject({
      credit_account: '2084',
      vat_treatment: null,
    })
    expect(getTemplateById('membership_fee_received')).toMatchObject({
      credit_account: '3901',
      vat_treatment: 'exempt',
      requires_review: true,
    })
    expect(getTemplateById('membership_fee_received')?.special_rules_sv).toContain('4.5c')
  })

  it('validateTemplateForEntity names every form a multi-form template accepts', () => {
    const template = getTemplateById('personnel_salary')!
    expect(validateTemplateForEntity(template, 'ekonomisk_forening')).toEqual({ valid: true })
    const rejected = validateTemplateForEntity(template, 'enskild_firma')
    expect(rejected.valid).toBe(false)
    expect(rejected.error).toContain('aktiebolag, ekonomisk_forening')
  })

  it('all template IDs are unique', () => {
    const ids = BOOKING_TEMPLATES.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('all templates have valid required fields', () => {
    for (const t of BOOKING_TEMPLATES) {
      expect(t.id).toBeTruthy()
      expect(t.name_sv).toBeTruthy()
      expect(t.name_en).toBeTruthy()
      expect(t.group).toBeTruthy()
      expect(['expense', 'income', 'transfer']).toContain(t.direction)
      const forms = Array.isArray(t.entity_applicability) ? t.entity_applicability : [t.entity_applicability]
      expect(forms.length).toBeGreaterThan(0)
      for (const form of forms) {
        expect(['all', 'enskild_firma', 'aktiebolag', 'ideell_forening', 'ekonomisk_forening']).toContain(form)
      }
      expect(t.debit_account).toMatch(/^\d{4}$/)
      expect(t.credit_account).toMatch(/^\d{4}$/)
      expect(['full', 'non_deductible', 'conditional']).toContain(t.deductibility)
      expect(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'VERY_HIGH']).toContain(t.risk_level)
      expect(typeof t.requires_review).toBe('boolean')
      expect(t.impact_score).toBeGreaterThanOrEqual(1)
      expect(t.impact_score).toBeLessThanOrEqual(10)
      expect(t.auto_match_confidence).toBeGreaterThanOrEqual(0.5)
      expect(t.auto_match_confidence).toBeLessThanOrEqual(1.0)
      expect(typeof t.default_private).toBe('boolean')
      expect(t.fallback_category).toBeTruthy()
      expect(t.description_sv).toBeTruthy()
      expect(typeof t.common).toBe('boolean')
      expect(Array.isArray(t.mcc_codes)).toBe(true)
      expect(Array.isArray(t.keywords)).toBe(true)
      expect(t.keywords.length).toBeGreaterThan(0)
    }
  })

  it('all AB-specific override accounts are valid 4-digit strings', () => {
    for (const t of BOOKING_TEMPLATES) {
      if (t.debit_account_ab) {
        expect(t.debit_account_ab).toMatch(/^\d{4}$/)
      }
      if (t.credit_account_ab) {
        expect(t.credit_account_ab).toMatch(/^\d{4}$/)
      }
    }
  })

  it('vat_rate is consistent with vat_treatment', () => {
    for (const t of BOOKING_TEMPLATES) {
      if (t.vat_treatment === 'standard_25') {
        expect(t.vat_rate).toBe(0.25)
      } else if (t.vat_treatment === 'reduced_12') {
        expect(t.vat_rate).toBe(0.12)
      } else if (t.vat_treatment === 'reduced_6') {
        expect(t.vat_rate).toBe(0.06)
      } else if (t.vat_treatment === 'reverse_charge' || t.vat_treatment === 'export' || t.vat_treatment === 'exempt' || t.vat_treatment === null) {
        expect(t.vat_rate).toBe(0)
      }
    }
  })
})

// ============================================================
// Lookup Functions
// ============================================================

describe('getTemplateById', () => {
  it('returns correct template for known ID', () => {
    const t = getTemplateById('it_saas_subscription')
    expect(t).toBeDefined()
    expect(t!.name_sv).toBe('Programvara / SaaS')
    expect(t!.debit_account).toBe('5420')
  })

  it('returns undefined for unknown ID', () => {
    expect(getTemplateById('nonexistent')).toBeUndefined()
  })
})

// ============================================================
// Search
// ============================================================

describe('searchTemplates', () => {
  it('finds the 6 % sale template by livsmedel', () => {
    expect(searchTemplates('livsmedel').some((t) => t.id === 'revenue_reduced_6')).toBe(true)
  })

  it('finds templates by Swedish name', () => {
    const results = searchTemplates('lokalhyra')
    expect(results.length).toBeGreaterThan(0)
    expect(results.some((t) => t.id === 'premises_rent')).toBe(true)
  })

  it('finds templates by English name', () => {
    const results = searchTemplates('software')
    expect(results.length).toBeGreaterThan(0)
    expect(results.some((t) => t.id === 'it_saas_subscription')).toBe(true)
  })

  it('finds templates by keywords', () => {
    const results = searchTemplates('spotify')
    expect(results.length).toBeGreaterThan(0)
  })

  it('returns empty for empty query', () => {
    expect(searchTemplates('')).toEqual([])
  })

  it('filters by entity type', () => {
    const results = searchTemplates('pension', 'enskild_firma')
    // Should include EF-specific and 'all', but not AB-only
    for (const t of results) {
      expect(templateAppliesToForm(t, 'enskild_firma')).toBe(true)
    }
  })

  it('supports multi-token search', () => {
    const results = searchTemplates('annonsering EU')
    expect(results.some((t) => t.id === 'marketing_online_ads_eu')).toBe(true)
  })

  // Account-number matching (issue #1877): an all-digit token prefix-matches
  // the template's business account, so typing a konto in the booking
  // dialog's search field surfaces the templates that book to it.
  it('finds an expense template by its debit (business) account number', () => {
    const results = searchTemplates('5010')
    expect(results.some((t) => t.id === 'premises_rent')).toBe(true)
  })

  it('finds an income template by its credit (business) account number', () => {
    const results = searchTemplates('3001')
    expect(results.some((t) => t.id === 'revenue_standard_25')).toBe(true)
  })

  it('matches both legs of a transfer template', () => {
    const results = searchTemplates('1630')
    expect(results.some((t) => t.id === 'financial_tax_account')).toBe(true)
  })

  it('does not match the settlement leg (1930 must not light up every template)', () => {
    const results = searchTemplates('1930')
    expect(results.some((t) => t.id === 'premises_rent')).toBe(false)
    expect(results.some((t) => t.id === 'revenue_standard_25')).toBe(false)
    // Transfers legitimately involve the bank account on a business leg.
    expect(results.every((t) => t.direction === 'transfer')).toBe(true)
  })

  it('prefix-matches account numbers (partial konto narrows, text does not match accounts)', () => {
    expect(searchTemplates('501').some((t) => t.id === 'premises_rent')).toBe(true)
    // A non-digit token never matches via accounts.
    expect(searchTemplates('501x').some((t) => t.id === 'premises_rent')).toBe(false)
  })
})

// ============================================================
// findMatchingTemplates
// ============================================================

describe('findMatchingTemplates', () => {
  // Livsmedel moms is 6 % from 2026-04-01 through 2027-12-31 and 12 % before
  // and after (ML 2023:200 9 kap, SFS 2026:118 and 2026:119): a food sale is
  // proposed at the rate of its own date.
  it.each([
    ['2026-12-09', 'revenue_reduced_6', 'revenue_reduced_12'],
    ['2026-04-01', 'revenue_reduced_6', 'revenue_reduced_12'],
    ['2027-12-31', 'revenue_reduced_6', 'revenue_reduced_12'],
    ['2026-03-31', 'revenue_reduced_12', 'revenue_reduced_6'],
    ['2028-01-01', 'revenue_reduced_12', 'revenue_reduced_6'],
  ])('proposes the food rate of the sale date %s', (date, expected, other) => {
    const tx = makeTransaction({ date, amount: 1060, description: 'Försäljning livsmedel', merchant_name: null, mcc_code: null })
    const ids = findMatchingTemplates(tx).map((m) => m.template.id)
    expect(ids).toContain(expected)
    expect(ids).not.toContain(other)
  })

  it('proposes food sale templates without throwing when the row has no date', () => {
    const tx = { ...makeTransaction({ amount: 500, description: 'Försäljning livsmedel' }), date: undefined } as unknown as Transaction
    expect(() => findMatchingTemplates(tx)).not.toThrow()
  })

  it('keeps catering at 12 % and a word that only contains logi off the 12 % sale', () => {
    const catering = findMatchingTemplates(makeTransaction({ date: '2026-06-15', amount: 1120, description: 'Catering mat' }))
    expect(catering[0]?.template.id).toBe('revenue_reduced_12')
    expect(catering.map((m) => m.template.id)).not.toContain('revenue_reduced_6')
    const organic = findMatchingTemplates(makeTransaction({ date: '2026-06-15', amount: 1060, description: 'Ekologiska livsmedel' }))
    expect(organic.map((m) => m.template.id)).not.toContain('revenue_reduced_12')
  })

  it('does not read a payout reference ending in BOK as books sold at 6 % (crm#3127)', () => {
    const matches = (description: string) =>
      findMatchingTemplates(makeTransaction({ date: '2026-08-03', amount: 196.25, description, merchant_name: null, mcc_code: null }))
        .map((m) => m.template.id)
    expect(matches('1234567890 BOK')).toEqual([])
    expect(matches('Böcker julmarknad')).toContain('revenue_reduced_6')
    expect(matches('Såld e-bok')).toContain('revenue_reduced_6')
    // The picker still finds the template by the word.
    expect(searchTemplates('bok').some((t) => t.id === 'revenue_reduced_6')).toBe(true)
  })

  it('matches by MCC code with high confidence', () => {
    const tx = makeTransaction({
      amount: -500,
      mcc_code: 5541,
      description: 'Gas station',
      merchant_name: 'OKQ8',
    })
    const matches = findMatchingTemplates(tx)
    expect(matches.length).toBeGreaterThan(0)
    expect(matches[0].template.id).toBe('vehicle_fuel')
    expect(matches[0].confidence).toBeGreaterThan(0.3)
  })

  it('matches by keywords in description', () => {
    const tx = makeTransaction({
      amount: -299,
      description: 'Google Ads campaign',
      merchant_name: 'Google',
    })
    const matches = findMatchingTemplates(tx)
    expect(matches.some((m) => m.template.id === 'marketing_online_ads_eu')).toBe(true)
  })

  it('returns empty for a transaction with no signals', () => {
    const tx = makeTransaction({
      amount: -100,
      description: 'XYZ123ABC',
      mcc_code: null,
      merchant_name: null,
    })
    const matches = findMatchingTemplates(tx)
    expect(matches).toEqual([])
  })

  it('filters by entity type', () => {
    const tx = makeTransaction({
      amount: -5000,
      description: 'Löneutbetalning',
    })
    const matches = findMatchingTemplates(tx, 'enskild_firma')
    // Personnel salary is AB-only, should not appear
    for (const m of matches) {
      expect(templateAppliesToForm(m.template, 'enskild_firma')).toBe(true)
    }
  })

  it('does not match expense templates for positive amounts', () => {
    const tx = makeTransaction({
      amount: 1000,
      description: 'Bensin okq8',
      mcc_code: 5541,
    })
    const matches = findMatchingTemplates(tx)
    // vehicle_fuel is an expense template, should not match positive amount
    expect(matches.every((m) => m.template.direction !== 'expense')).toBe(true)
  })

  it('returns max 10 results', () => {
    const tx = makeTransaction({
      amount: -100,
      description: 'software subscription cloud hosting domain',
      mcc_code: 5817,
    })
    const matches = findMatchingTemplates(tx)
    expect(matches.length).toBeLessThanOrEqual(10)
  })

  it('results are sorted by confidence descending', () => {
    const tx = makeTransaction({
      amount: -999,
      description: 'Google cloud hosting',
      mcc_code: 4816,
    })
    const matches = findMatchingTemplates(tx)
    for (let i = 1; i < matches.length; i++) {
      expect(matches[i - 1].confidence).toBeGreaterThanOrEqual(matches[i].confidence)
    }
  })
})

// ============================================================
// stripBankNoise: protects the matcher from bank-prefix noise
// ============================================================

describe('stripBankNoise', () => {
  it('strips "överföring via internet" before keyword matching', () => {
    expect(stripBankNoise('milersättning april överföring via internet')).toBe(
      'milersättning april'
    )
  })

  it('strips "autogiro" suffix', () => {
    expect(stripBankNoise('elräkning autogiro')).toBe('elräkning')
  })

  it('strips "bg-betalning" and "bgmax"', () => {
    expect(stripBankNoise('vattenfall bg-betalning')).toBe('vattenfall')
    expect(stripBankNoise('kund x bgmax')).toBe('kund x')
  })

  it('strips multiple noise phrases at once', () => {
    expect(stripBankNoise('swish till anna överföring')).toBe('anna')
  })

  it('preserves real merchant text after stripping', () => {
    expect(stripBankNoise('kortköp ica supermarket')).toBe('ica supermarket')
  })

  it('is a no-op when no noise phrases are present', () => {
    expect(stripBankNoise('lokalhyra mars 2026')).toBe('lokalhyra mars 2026')
  })

  it('strips Handelsbanken\'s truncated "internet bet" so it never reads as an internet subscription', () => {
    expect(stripBankNoise('internet bet 1')).toBe('1')
    expect(stripBankNoise('internet bet 1 if skadeförsäkring')).toBe('1 if skadeförsäkring')
  })
})

// ============================================================
// Milersättning / traktamente routing: regression guards for
// the "Överföring via internet" → 6230 Internet miscategorization
// ============================================================

describe('milersättning routing', () => {
  it('matches personnel_mileage_taxfree (7331) for "milersättning"', () => {
    const tx = makeTransaction({
      amount: -1496,
      description: 'milersättning april',
    })
    const matches = findMatchingTemplates(tx)
    expect(matches[0]?.template.id).toBe('personnel_mileage_taxfree')
    expect(matches[0]?.template.debit_account).toBe('7331')
  })

  it('does NOT match telecom_internet when description contains "överföring via internet"', () => {
    const tx = makeTransaction({
      amount: -1496,
      description: 'milersättning april Överföring via internet',
    })
    const matches = findMatchingTemplates(tx)
    // The fragile substring match used to fire telecom_internet (6230 + 25% VAT)
    // because the bank suffix contains the word "internet". After stripping
    // bank noise, only milersättning should match.
    expect(matches.find((m) => m.template.id === 'telecom_internet')).toBeUndefined()
    expect(matches[0]?.template.id).toBe('personnel_mileage_taxfree')
  })

  it('books "Insättning skattekonto" on the company skattekonto account (PH 175)', () => {
    const template = getTemplateById('financial_tax_account')!
    const payment = makeTransaction({ amount: -5000, description: 'Skatteverket' })
    const on2012 = buildMappingResultFromTemplate(template, payment, 'enskild_firma', true, '2012')
    expect([on2012.debit_account, on2012.credit_account]).toEqual(['2012', '1930'])
    const on1630 = buildMappingResultFromTemplate(template, payment, 'enskild_firma', true, '1630')
    expect([on1630.debit_account, on1630.credit_account]).toEqual(['1630', '1930'])
    // Without an account (no caller resolved one) the catalog's own 1630.
    expect(buildMappingResultFromTemplate(template, payment, 'aktiebolag').debit_account).toBe('1630')
  })

  it('emits no VAT lines for milersättning (employee reimbursement, not a purchase)', () => {
    const template = getTemplateById('personnel_mileage_taxfree')
    expect(template).toBeDefined()
    const tx = makeTransaction({ amount: -1496 })
    const result = buildMappingResultFromTemplate(template!, tx, 'aktiebolag')
    expect(result.debit_account).toBe('7331')
    expect(result.vat_lines).toHaveLength(0)
  })

  it('"körersättning" also matches personnel_mileage_taxfree', () => {
    const tx = makeTransaction({
      amount: -1850,
      description: 'körersättning Q1',
    })
    const matches = findMatchingTemplates(tx)
    expect(matches[0]?.template.id).toBe('personnel_mileage_taxfree')
  })

  it('still resolves real internet bills via the telecom_internet template', () => {
    // Make sure we didn't break legitimate internet-bill matching by adding
    // noise stripping. The merchant signal carries the match.
    const tx = makeTransaction({
      amount: -399,
      description: 'Bahnhof bredband mars',
      merchant_name: 'Bahnhof',
    })
    const matches = findMatchingTemplates(tx)
    expect(matches[0]?.template.id).toBe('telecom_internet')
  })
})

describe('traktamente routing', () => {
  it('matches personnel_per_diem_sweden_taxfree (7321) for "traktamente"', () => {
    const tx = makeTransaction({
      amount: -290,
      description: 'traktamente Stockholm april',
    })
    const matches = findMatchingTemplates(tx)
    expect(matches[0]?.template.id).toBe('personnel_per_diem_sweden_taxfree')
    expect(matches[0]?.template.debit_account).toBe('7321')
  })

  it('matches utlandstraktamente → 7323', () => {
    const tx = makeTransaction({
      amount: -800,
      description: 'utlandstraktamente Tyskland',
    })
    const matches = findMatchingTemplates(tx)
    expect(matches[0]?.template.id).toBe('personnel_per_diem_abroad_taxfree')
    expect(matches[0]?.template.debit_account).toBe('7323')
  })

  it('emits no VAT lines for traktamente', () => {
    const template = getTemplateById('personnel_per_diem_sweden_taxfree')
    expect(template).toBeDefined()
    const tx = makeTransaction({ amount: -290 })
    const result = buildMappingResultFromTemplate(template!, tx, 'aktiebolag')
    expect(result.debit_account).toBe('7321')
    expect(result.vat_lines).toHaveLength(0)
  })
})

// ============================================================
// buildMappingResultFromTemplate
// ============================================================

describe('buildMappingResultFromTemplate', () => {
  const getTemplate = (id: string): BookingTemplate => {
    const t = getTemplateById(id)
    if (!t) throw new Error(`Template not found: ${id}`)
    return t
  }

  it('produces valid MappingResult for expense with 25% VAT', () => {
    const template = getTemplate('it_saas_subscription')
    const tx = makeTransaction({ amount: -1250 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.debit_account).toBe('5420')
    expect(result.credit_account).toBe('1930')
    expect(result.template_id).toBe('it_saas_subscription')
    expect(result.rule).toBeNull()
    expect(result.confidence).toBe(1.0)
    expect(result.vat_lines).toHaveLength(1)
    expect(result.vat_lines[0].account_number).toBe('2641')
    expect(result.vat_lines[0].debit_amount).toBe(250) // 1250 * 0.25 / 1.25 = 250
  })

  it('produces valid MappingResult for expense with 12% VAT', () => {
    const template = getTemplate('travel_hotel')
    const tx = makeTransaction({ amount: -1120 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    // 5830 Kost och logi, not 5820 Hyrbilskostnader. This assertion used to
    // read 5820, which pinned a real bug: the Hotell template posted hotel
    // nights into car hire. It balanced, so nothing ever complained.
    expect(result.debit_account).toBe('5830')
    expect(result.vat_lines).toHaveLength(1)
    expect(result.vat_lines[0].account_number).toBe('2641')
    expect(result.vat_lines[0].debit_amount).toBe(120) // 1120 * 0.12 / 1.12 = 120
  })

  it('produces valid MappingResult for expense with 6% VAT', () => {
    const template = getTemplate('travel_transport')
    const tx = makeTransaction({ amount: -530 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.vat_lines).toHaveLength(1)
    expect(result.vat_lines[0].account_number).toBe('2641')
    expect(result.vat_lines[0].debit_amount).toBe(30) // 530 * 0.06 / 1.06 = 30
  })

  it('produces reverse charge lines for EU purchases (fiktiv moms + basbelopp)', () => {
    const template = getTemplate('it_saas_eu')
    const tx = makeTransaction({ amount: -1000 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    // Four lines: fiktiv-moms pair + basbelopp pair. Without the basbelopp
    // pair the deklaration is rejected with FK004 (ruta 30-32 without 20-24).
    expect(result.vat_lines).toHaveLength(4)
    // Fiktiv ingående moms (EU: 2645)
    expect(result.vat_lines[0].account_number).toBe('2645')
    expect(result.vat_lines[0].debit_amount).toBe(250)
    // Fiktiv utgående moms (25%: 2614)
    expect(result.vat_lines[1].account_number).toBe('2614')
    expect(result.vat_lines[1].credit_amount).toBe(250)
    // Basbelopp EU services 25% → ruta 21
    expect(result.vat_lines[2].account_number).toBe('4535')
    expect(result.vat_lines[2].debit_amount).toBe(1000)
    // Motkonto basbelopp
    expect(result.vat_lines[3].account_number).toBe('4598')
    expect(result.vat_lines[3].credit_amount).toBe(1000)
  })

  it('defaults to eu_business supplier type when not set on template', () => {
    // it_cloud_hosting has no explicit reverse_charge_supplier_type
    const template = getTemplate('it_cloud_hosting')
    const tx = makeTransaction({ amount: -800 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.vat_lines).toHaveLength(4)
    // Defaults to EU services → 4535
    expect(result.vat_lines[2].account_number).toBe('4535')
    expect(result.vat_lines[2].debit_amount).toBe(800)
  })

  it('uses 4531 basbelopp for non-EU supplier type', () => {
    const template: BookingTemplate = {
      ...getTemplate('it_cloud_hosting'),
      reverse_charge_supplier_type: 'non_eu_business',
    }
    const tx = makeTransaction({ amount: -1000 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.vat_lines).toHaveLength(4)
    expect(result.vat_lines[0].account_number).toBe('2645') // non-EU still uses 2645
    expect(result.vat_lines[2].account_number).toBe('4531') // non-EU services → ruta 22
  })

  it('uses 4425 basbelopp and 2647 for domestic (swedish) reverse charge', () => {
    const template: BookingTemplate = {
      ...getTemplate('it_cloud_hosting'),
      reverse_charge_supplier_type: 'swedish_business',
    }
    const tx = makeTransaction({ amount: -1000 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.vat_lines).toHaveLength(4)
    // Domestic RC uses 2647 (ML 16 kap) for the input pair
    expect(result.vat_lines[0].account_number).toBe('2647')
    // Domestic services (byggtjänster) → 4425, ruta 24
    expect(result.vat_lines[2].account_number).toBe('4425')
  })

  it('books no basbelopp when the template already debits a basis account, once the door settles it', () => {
    const template: BookingTemplate = {
      ...getTemplate('it_cloud_hosting'),
      debit_account: '4535', // user-customized template that books directly to basis
    }
    const tx = makeTransaction({ amount: -1000 })
    // The builder books the complete set; the booking door settles the pair
    // on the debit account with the chart (rc-basis-reconcile.ts).
    const result = reconcileRcBasisWithCostLines(buildMappingResultFromTemplate(template, tx, 'enskild_firma'), new Map())

    // Only the fiktiv-moms pair: basbelopp would double-count.
    expect(result.vat_lines).toHaveLength(2)
    expect(result.vat_lines[0].account_number).toBe('2645')
    expect(result.vat_lines[1].account_number).toBe('2614')
  })

  it('books no basbelopp when the debit account has a reverse-charge momskod, once the door settles it (crm#1096)', () => {
    const template = getTemplate('it_saas_eu') // 5420 Programvaror
    const tx = makeTransaction({ amount: -1000 })
    const built = buildMappingResultFromTemplate(template, tx, 'enskild_firma')
    expect(built.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614', '4535', '4598'])

    const configured = reconcileRcBasisWithCostLines(
      built,
      chartVatTreatmentsOf([{ account_number: '5420', default_vat_treatment: 'reverse_charge_eu_services' }]),
    )
    expect(configured.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
    // An ordinary 5420 keeps the pair.
    expect(reconcileRcBasisWithCostLines(built, chartVatTreatmentsOf([{ account_number: '5420' }]))).toBe(built)
  })

  it('produces no VAT lines for exempt expenses', () => {
    const template = getTemplate('premises_rent')
    const tx = makeTransaction({ amount: -10000 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.vat_lines).toHaveLength(0)
  })

  it('produces no VAT lines for non-deductible templates', () => {
    const template = getTemplate('private_withdrawal_ef')
    const tx = makeTransaction({ amount: -5000 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.vat_lines).toHaveLength(0)
    expect(result.default_private).toBe(true)
  })

  it('produces output VAT lines for income with 25% VAT', () => {
    const template = getTemplate('revenue_standard_25')
    const tx = makeTransaction({ amount: 12500 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.debit_account).toBe('1930')
    expect(result.credit_account).toBe('3001')
    expect(result.vat_lines).toHaveLength(1)
    expect(result.vat_lines[0].account_number).toBe('2611')
    expect(result.vat_lines[0].credit_amount).toBe(2500) // 12500 * 0.25 / 1.25 = 2500
  })

  it('produces output VAT lines for income with 12% VAT', () => {
    const template = getTemplate('revenue_reduced_12')
    const tx = makeTransaction({ amount: 1120 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.vat_lines).toHaveLength(1)
    expect(result.vat_lines[0].account_number).toBe('2621')
    expect(result.vat_lines[0].credit_amount).toBe(120)
  })

  it('resolves AB-specific accounts for aktiebolag', () => {
    const template = getTemplate('education_course')
    const tx = makeTransaction({ amount: -5000 })

    const efResult = buildMappingResultFromTemplate(template, tx, 'enskild_firma')
    expect(efResult.debit_account).toBe('6991')

    const abResult = buildMappingResultFromTemplate(template, tx, 'aktiebolag')
    expect(abResult.debit_account).toBe('7610')
  })

  it('books an ekonomisk förening course to the same account through the template and the category mapping', () => {
    // Both resolvers (templateAccountForForm and getExpenseAccount) put the
    // form's education cost on 7610, the personnel account, so the account
    // does not depend on which path the user took.
    const tx = makeTransaction({ amount: -5000 })
    const viaTemplate = buildMappingResultFromTemplate(getTemplate('education_course'), tx, 'ekonomisk_forening')
    const viaCategory = getCategoryAccountMapping('expense_education', -5000, true, 'ekonomisk_forening')
    expect(viaTemplate.debit_account).toBe('7610')
    expect(viaCategory.debitAccount).toBe('7610')
  })

  it('resolves AB-specific private account', () => {
    const template = getTemplate('private_expense')
    const tx = makeTransaction({ amount: -300 })

    const efResult = buildMappingResultFromTemplate(template, tx, 'enskild_firma')
    expect(efResult.debit_account).toBe('2013')

    const abResult = buildMappingResultFromTemplate(template, tx, 'aktiebolag')
    expect(abResult.debit_account).toBe('2893')
  })

  // Skatteverket, "Fylla i NE-bilagan, Skattemässiga justeringar", R38:
  // "Utgifter för eget pensionssparande ska du ha bokfört mot eget kapital,
  // som eget uttag. Du gör avdraget genom att fylla i beloppet i R38." On a
  // cost account the premium lowered the booked result and R38 took it again.
  it("books the owner's own pension premium as an eget uttag (2013), never as a cost", () => {
    const template = getTemplate('insurance_pension_ef')
    const result = buildMappingResultFromTemplate(template, makeTransaction({ amount: -2_000, description: 'AVANZA PENSION' }), 'enskild_firma')

    expect(result.debit_account).toBe('2013')
    expect(result.credit_account).toBe('1930')
    expect(result.default_private).toBe(true)
    expect(result.vat_lines).toEqual([])
    expect(template.group).toBe('private_transfers')
    expect(template.special_rules_sv).toContain('R38')
  })

  it("does not take an employee's ITP premium for the owner's own pension", () => {
    const tx = makeTransaction({ amount: -3_000, description: 'ITP PREMIE', merchant_name: null, mcc_code: null })
    const ids = findMatchingTemplates(tx, 'enskild_firma').map((m) => m.template.id)
    expect(ids).not.toContain('insurance_pension_ef')
  })

  it('books an ideell förening private expense to the member account 2890, never an owner account', () => {
    const tx = makeTransaction({ amount: -300 })
    const privat = buildMappingResultFromTemplate(getTemplate('private_expense'), tx, 'ideell_forening')
    expect(privat.debit_account).toBe('2890')
    expect(privat.credit_account).toBe('1930')
    // Non-owner templates keep their base (EF) account for a förening.
    const course = buildMappingResultFromTemplate(getTemplate('education_course'), tx, 'ideell_forening')
    expect(course.debit_account).toBe('6991')
  })

  it('includes template_id in the MappingResult', () => {
    const template = getTemplate('bank_fees')
    const tx = makeTransaction({ amount: -49 })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.template_id).toBe('bank_fees')
    expect(result.rule).toBeNull()
  })

  it('sets description with template name and transaction description', () => {
    const template = getTemplate('vehicle_fuel')
    const tx = makeTransaction({ amount: -800, description: 'OKQ8 tankstation' })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    expect(result.description).toBe('Drivmedel & Laddning: OKQ8 tankstation')
  })

  // Foreign-currency transactions: the mall must always emit SEK amounts
  // (issue #442). Previously buildMappingResultFromTemplate used
  // Math.abs(transaction.amount) (which is in the source currency) to
  // compute VAT lines, producing a verifikation in mixed currencies.
  it('emits SEK amounts when transaction currency is USD (issue #442)', () => {
    const template = getTemplate('it_saas_subscription') // 25% input VAT
    const tx = makeTransaction({
      amount: -125,           // -125 USD
      currency: 'USD',
      amount_sek: -1250,      // pre-converted to SEK
      exchange_rate: 10,
    })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    // VAT line debit must be 250 SEK (1250 * 0.25 / 1.25), not 25 USD
    expect(result.vat_lines).toHaveLength(1)
    expect(result.vat_lines[0].account_number).toBe('2641')
    expect(result.vat_lines[0].debit_amount).toBe(250)
  })

  it('falls back to amount * exchange_rate when amount_sek is missing', () => {
    const template = getTemplate('it_saas_subscription')
    const tx = makeTransaction({
      amount: -100,
      currency: 'EUR',
      amount_sek: null,
      exchange_rate: 11.5,
    })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    // 100 * 11.5 = 1150 SEK; 1150 * 0.25 / 1.25 = 230 SEK
    expect(result.vat_lines[0].debit_amount).toBe(230)
  })

  it('emits SEK amounts for EU reverse-charge on a non-SEK transaction', () => {
    const template = getTemplate('it_saas_eu')
    const tx = makeTransaction({
      amount: -100,
      currency: 'USD',
      amount_sek: -1000,
      exchange_rate: 10,
    })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    // Fiktiv-moms pair sized at 25% of 1000 SEK = 250, not 25 USD
    expect(result.vat_lines).toHaveLength(4)
    expect(result.vat_lines[0].debit_amount).toBe(250)   // 2645
    expect(result.vat_lines[1].credit_amount).toBe(250)  // 2614
    expect(result.vat_lines[2].debit_amount).toBe(1000)  // 4535 basbelopp
    expect(result.vat_lines[3].credit_amount).toBe(1000) // 4608
  })

  it('emits SEK amounts for output VAT on non-SEK income', () => {
    const template = getTemplate('revenue_standard_25')
    const tx = makeTransaction({
      amount: 100,
      currency: 'USD',
      amount_sek: 1000,
      exchange_rate: 10,
    })
    const result = buildMappingResultFromTemplate(template, tx, 'enskild_firma')

    // Output VAT at 25% on 1000 SEK = 200, not 20 USD
    expect(result.vat_lines).toHaveLength(1)
    expect(result.vat_lines[0].account_number).toBe('2611')
    expect(result.vat_lines[0].credit_amount).toBe(200)
  })
})

// ============================================================
// Template Curation Helpers
// ============================================================

describe('getCommonTemplates', () => {
  it('returns only templates with common: true', () => {
    const common = getCommonTemplates()
    expect(common.length).toBeGreaterThan(0)
    for (const t of common) {
      expect(t.common).toBe(true)
    }
  })

  it('filters by entity type', () => {
    const efCommon = getCommonTemplates('enskild_firma')
    for (const t of efCommon) {
      expect(templateAppliesToForm(t, 'enskild_firma')).toBe(true)
    }
  })

  it('filters by direction', () => {
    const expenses = getCommonTemplates(undefined, 'expense')
    for (const t of expenses) {
      expect(t.direction).toBe('expense')
    }
  })
})

describe('getAdvancedTemplates', () => {
  it('returns only templates with common: false', () => {
    const advanced = getAdvancedTemplates()
    expect(advanced.length).toBeGreaterThan(0)
    for (const t of advanced) {
      expect(t.common).toBe(false)
    }
  })

  it('common + advanced = all templates (for a given entity/direction)', () => {
    const common = getCommonTemplates()
    const advanced = getAdvancedTemplates()
    expect(common.length + advanced.length).toBe(BOOKING_TEMPLATES.length)
  })
})

describe('validateTemplateForEntity', () => {
  it('accepts template with entity_applicability "all"', () => {
    const template = getTemplateById('premises_rent')!
    const result = validateTemplateForEntity(template, 'aktiebolag')
    expect(result.valid).toBe(true)
  })

  it('accepts EF template for EF entity', () => {
    const template = getTemplateById('private_withdrawal_ef')!
    const result = validateTemplateForEntity(template, 'enskild_firma')
    expect(result.valid).toBe(true)
  })

  it('rejects EF template for AB entity', () => {
    const template = getTemplateById('private_withdrawal_ef')!
    const result = validateTemplateForEntity(template, 'aktiebolag')
    expect(result.valid).toBe(false)
    expect(result.error).toContain('enskild_firma')
  })

  it('rejects AB template for EF entity', () => {
    const template = getTemplateById('personnel_salary')!
    const result = validateTemplateForEntity(template, 'enskild_firma')
    expect(result.valid).toBe(false)
    expect(result.error).toContain('aktiebolag')
  })
})

// ============================================================
// New/Split Templates
// ============================================================

describe('new and split templates', () => {
  it('has marketing_online_ads_eu with reverse_charge', () => {
    const t = getTemplateById('marketing_online_ads_eu')
    expect(t).toBeDefined()
    expect(t!.vat_treatment).toBe('reverse_charge')
    expect(t!.common).toBe(true)
    expect(t!.requires_vat_registration_data).toBe(true)
  })

  it('has marketing_online_ads_domestic with standard_25', () => {
    const t = getTemplateById('marketing_online_ads_domestic')
    expect(t).toBeDefined()
    expect(t!.vat_treatment).toBe('standard_25')
    expect(t!.common).toBe(false)
  })

  it('has representation_internal on 7632 with deductible VAT', () => {
    // 7622 is Sjuk- och hälsovård, ej avdragsgill. A staff meal is not
    // income-tax deductible since 2017 (IL 16 kap. 2 §), so it books on 7632
    // Personalrepresentation, ej avdragsgill (accounted#86); its VAT stays
    // deductible on a base of at most 300 kr excl. moms per person.
    const t = getTemplateById('representation_internal')
    expect(t).toBeDefined()
    expect(t!.debit_account).toBe('7632')
    expect(t!.vat_treatment).toBe('reduced_12')
    expect(t!.common).toBe(true)
    expect(t!.special_rules_sv).toContain('underlag om högst 300 kr exkl. moms per person och tillfälle')
    expect(t!.special_rules_sv).not.toMatch(/Momsavdrag på högst 300/)
    expect(t!.deductibility_note_sv).toContain('7631')
  })

  it("books Stripe's processing fees as an exempt payment service: 6570, no reverse charge (issue #131)", () => {
    const t = getTemplateById('payment_fees_eu')
    expect(t).toBeDefined()
    expect(t!.debit_account).toBe('6570')
    expect(t!.vat_treatment).toBe('exempt')
    expect(t!.requires_vat_registration_data).toBeUndefined()
    expect(t!.special_rules_sv).toContain('ML 10 kap. 33 §')
    expect(t!.keywords).toContain('stripe')
  })

  it('has shareholder_loan_received (AB, D:1930 K:2393)', () => {
    const t = getTemplateById('shareholder_loan_received')
    expect(t).toBeDefined()
    expect(t!.debit_account).toBe('1930')
    expect(t!.credit_account).toBe('2393')
    expect(t!.entity_applicability).toEqual(['aktiebolag'])
    expect(t!.common).toBe(true)
  })

  it('has shareholder_loan_disbursed (AB, D:1685 K:1930)', () => {
    const t = getTemplateById('shareholder_loan_disbursed')
    expect(t).toBeDefined()
    expect(t!.debit_account).toBe('1685')
    expect(t!.credit_account).toBe('1930')
    expect(t!.entity_applicability).toEqual(['aktiebolag'])
    expect(t!.common).toBe(false)
  })

  it('personnel_employer_tax uses debit account 2731 (liability clearing)', () => {
    const t = getTemplateById('personnel_employer_tax')
    expect(t).toBeDefined()
    expect(t!.debit_account).toBe('2731')
  })

  it('personnel_salary has special_rules_sv warning', () => {
    const t = getTemplateById('personnel_salary')
    expect(t).toBeDefined()
    expect(t!.special_rules_sv).toContain('nettolön')
    expect(t!.requires_review).toBe(true)
  })

  // accounted#86: a meal at representation is not income-tax deductible since
  // 2017 (IL 16 kap. 2 §), so the meal template books 6072, not 6071.
  it('representation_external books a meal on 6072 Representation, ej avdragsgill', () => {
    const t = getTemplateById('representation_external')!
    expect(t.debit_account).toBe('6072')
    expect(t.debit_account_ab).toBeUndefined()
    for (const form of ['enskild_firma', 'aktiebolag', 'ekonomisk_forening', 'ideell_forening'] as const) {
      const result = buildMappingResultFromTemplate(t, makeTransaction({ amount: -268.8 }), form)
      expect(result.debit_account).toBe('6072')
    }
  })

  // ML 13 kap. 24-25 §§: 300 kr is the VAT BASE per person and occasion. The
  // old note said "Momsavdrag på högst 300 kr/person", the deduction itself.
  it('representation_external says 300 kr is the VAT base, not the deduction', () => {
    const note = getTemplateById('representation_external')!.deductibility_note_sv!
    expect(note).toContain('underlag om högst 300 kr exkl. moms per person och tillfälle')
    expect(note).not.toMatch(/Momsavdrag på högst 300/)
    expect(note).toContain('36 kr')
    expect(note).toContain('schablon 46 kr')
    // Where the deductible kind still goes.
    expect(note).toContain('Enklare förtäring')
    expect(note).toContain('6071')
  })

  it('representation_external VAT: the whole 12 % moms under the cap, as the note says', () => {
    // Two people, 240 kr excl. moms (120 kr each, under 300): 28.80 kr moms,
    // all of it deductible. The template has no participant count, so above
    // the cap the reviewer adjusts the moms line, which the note asks for.
    const t = getTemplateById('representation_external')!
    const result = buildMappingResultFromTemplate(t, makeTransaction({ amount: -268.8 }), 'enskild_firma')
    expect(result.vat_lines).toEqual([
      expect.objectContaining({ account_number: '2641', debit_amount: 28.8, credit_amount: 0 }),
    ])
    expect(t.requires_review).toBe(true)
  })

  // accounted#86: a gift is not a meal (6071 within 300 kr, usually 25 %
  // moms), so gift words no longer propose a meal template: no suggestion
  // beats a wrong one.
  it.each(['Gåva', 'Present', 'Presentkort'])('no meal template matches a gift worded "%s"', (word) => {
    const meals = ['representation_external', 'representation_internal']
    const tx = makeTransaction({ amount: -450, description: word, merchant_name: 'Blomsterhandeln', mcc_code: null })
    expect(findMatchingTemplates(tx).map((m) => m.template.id).filter((id) => meals.includes(id))).toEqual([])
    for (const id of meals) {
      expect(getTemplateById(id)!.keywords.filter((k) => /gåva|^present/i.test(k))).toEqual([])
    }
  })

  it('still matches a customer lunch to the meal template', () => {
    const tx = makeTransaction({ amount: -268.8, description: 'Kundlunch', merchant_name: 'Restaurang Exempel', mcc_code: null })
    expect(findMatchingTemplates(tx).map((m) => m.template.id)).toContain('representation_external')
  })

  it('representation_external says syfte and deltagare can be written, not only uploaded (crm#1342)', () => {
    const rule = getTemplateById('representation_external')!.special_rules_sv!
    expect(rule).toContain('syfte och deltagare')
    expect(rule).toContain('anteckning')
    expect(rule).toContain('bifoga')
  })
})

// ============================================================
// applySettlementAccount: bank-leg routing for non-1930 accounts
// ============================================================

describe('applySettlementAccount (bank-leg routing)', () => {
  it('routes the bank_interest_income debit leg to the transaction settlement account', () => {
    const template = getTemplateById('bank_interest_income')
    expect(template).toBeDefined()
    const tx = makeTransaction({ amount: 50, currency: 'SEK' })
    const base = buildMappingResultFromTemplate(template!, tx, 'enskild_firma')
    // Template hardcodes 1930 as the bank leg.
    expect(base.debit_account).toBe('1930')
    expect(base.credit_account).toBe('8310')

    // Interest that landed on a savings account mapped to 1931 must debit 1931,
    // not 1930: otherwise the real bank transaction never reconciles.
    const routed = applySettlementAccount(base, '1931', tx.amount)
    expect(routed.debit_account).toBe('1931')
    expect(routed.credit_account).toBe('8310')
  })

  it('routes the bank_fees credit leg to the transaction settlement account', () => {
    const template = getTemplateById('bank_fees')
    expect(template).toBeDefined()
    const tx = makeTransaction({ amount: -29, currency: 'SEK' })
    const base = buildMappingResultFromTemplate(template!, tx, 'enskild_firma')
    expect(base.debit_account).toBe('6570')
    expect(base.credit_account).toBe('1930')

    const routed = applySettlementAccount(base, '1931', tx.amount)
    expect(routed.debit_account).toBe('6570')
    expect(routed.credit_account).toBe('1931')
  })

  it('is a no-op when the settlement account is 1930 (legacy/unresolved rows)', () => {
    const template = getTemplateById('bank_interest_income')!
    const tx = makeTransaction({ amount: 50, currency: 'SEK' })
    const base = buildMappingResultFromTemplate(template, tx, 'enskild_firma')
    const routed = applySettlementAccount(base, '1930', tx.amount)
    expect(routed.debit_account).toBe('1930')
    expect(routed.credit_account).toBe('8310')
  })
})

// ============================================================
// VAT registration: a non-registered company books no moms line
// (lib/bookkeeping/vat-registration.ts)
// ============================================================

describe('buildMappingResultFromTemplate: VAT registration', () => {
  it('a registered company (true, null or undefined) books the 25 % template exactly as before', () => {
    const template = getTemplateById('it_saas_subscription')!
    const tx = makeTransaction({ amount: -1250 })
    const baseline = buildMappingResultFromTemplate(template, tx, 'enskild_firma')
    for (const flag of [true, null, undefined]) {
      expect(buildMappingResultFromTemplate(template, tx, 'enskild_firma', flag)).toEqual(baseline)
    }
    expect(baseline.vat_lines).toEqual([
      expect.objectContaining({ account_number: '2641', debit_amount: 250 }),
    ])
  })

  it('a non-registered company books the 25 % template gross with no ingående moms', () => {
    const template = getTemplateById('it_saas_subscription')!
    const result = buildMappingResultFromTemplate(
      template, makeTransaction({ amount: -1250 }), 'ideell_forening', false,
    )
    expect(result.template_id).toBe('it_saas_subscription')
    expect(result.debit_account).toBe('5420')
    expect(result.credit_account).toBe('1930')
    expect(result.vat_lines).toEqual([])
  })

  it('keeps every reverse-charge leg for a non-registered company', () => {
    const template = BOOKING_TEMPLATES.find(
      (t) => t.vat_treatment === 'reverse_charge' && t.deductibility !== 'non_deductible' && !t.default_private,
    )!
    expect(template).toBeDefined()
    const tx = makeTransaction({ amount: -1000 })
    const registered = buildMappingResultFromTemplate(template, tx, 'aktiebolag')
    const notRegistered = buildMappingResultFromTemplate(template, tx, 'aktiebolag', false)
    expect(notRegistered.vat_lines).toEqual(registered.vat_lines)
    expect(notRegistered.vat_lines.length).toBeGreaterThan(0)
  })
})

// ============================================================
// Reverse charge follows the supplier's location (crm#1028):
// a service from another EU country is ruta 21, from outside the EU ruta 22
// ============================================================

describe('reverse-charge software lands in the box of the supplier location', () => {
  const topFor = (description: string, mcc_code: number | null = null) =>
    findMatchingTemplates(
      makeTransaction({ description, original_description: description, merchant_name: null, amount: -1000, mcc_code }),
      'aktiebolag',
    )[0]?.template

  /** The VAT lines of a 1 000 kr purchase, each with the declaration box its account feeds. */
  const linesFor = (template: BookingTemplate) =>
    buildMappingResultFromTemplate(template, makeTransaction({ amount: -1000 }), 'aktiebolag').vat_lines.map((l) => ({
      account: l.account_number,
      debit: l.debit_amount,
      credit: l.credit_amount,
      box: ACCOUNT_RUTA[l.account_number]?.box,
    }))

  it.each(['Google Workspace', 'GOOGLE*WORKSPACE', 'GOOGLE *WORKSPACE', 'GOOGLE GSUITE', 'GOOGLE*GSUITE'])(
    'proposes the EU template for Google Workspace, billed from Ireland: %s',
    (text) => {
      expect(topFor(text)?.id).toBe('it_saas_eu')
    },
  )

  it('keeps Google Workspace on the EU template when the card MCC is one the 25 % SaaS template shares', () => {
    expect(topFor('Google Workspace', 5817)?.id).toBe('it_saas_eu')
  })

  it.each(['SUPABASE', 'SUPABASE,SINGAPORE,SG'])('proposes the non-EU template for Supabase: %s', (text) => {
    expect(topFor(text)?.id).toBe('it_saas_non_eu')
  })

  it('keeps Supabase off the 25 % SaaS template on a software-store MCC card row', () => {
    expect(topFor('SUPABASE', 5734)?.id).toBe('it_saas_non_eu')
  })

  it('books Google Workspace with the basis in ruta 21, output VAT on 2614 (ruta 30) and input VAT on 2645 (ruta 48)', () => {
    expect(linesFor(topFor('Google Workspace')!)).toEqual([
      { account: '2645', debit: 250, credit: 0, box: 'ruta48' },
      { account: '2614', debit: 0, credit: 250, box: 'ruta30' },
      { account: '4535', debit: 1000, credit: 0, box: 'ruta21' },
      { account: '4598', debit: 0, credit: 1000, box: undefined },
    ])
  })

  it('books Supabase with the basis in ruta 22, never ruta 21, and the same 2614/2645 pair', () => {
    expect(linesFor(topFor('SUPABASE')!)).toEqual([
      { account: '2645', debit: 250, credit: 0, box: 'ruta48' },
      { account: '2614', debit: 0, credit: 250, box: 'ruta30' },
      { account: '4531', debit: 1000, credit: 0, box: 'ruta22' },
      { account: '4598', debit: 0, credit: 1000, box: undefined },
    ])
  })

  it('puts the basis in the box resolveVatTreatmentRuta gives the supplier location', () => {
    const treatment = { eu_business: 'reverse_charge_eu_services', non_eu_business: 'reverse_charge_non_eu_services' } as const
    for (const id of ['it_saas_eu', 'it_cloud_hosting', 'it_saas_non_eu', 'it_services_foreign']) {
      const t = getTemplateById(id)!
      const supplier = t.reverse_charge_supplier_type ?? 'eu_business'
      if (supplier === 'swedish_business') throw new Error(`${id} is not a foreign-supplier template`)
      const basis = linesFor(t).find((l) => /^45\d{2}$/.test(l.account) && l.debit > 0)
      expect(basis?.box, id).toBe(resolveVatTreatmentRuta(treatment[supplier], Number(t.debit_account.charAt(0)))!.box)
    }
  })

  // GitHub, Inc. bills from the US; Microsoft's Copilot is billed from Ireland
  // (counterpart directory). The word 'copilot' alone names both (crm#1431).
  it.each(['GitHub Copilot', 'GITHUB, INC.', 'GITHUB  INC', 'PAYPAL *GITHUB INC'])(
    'proposes the non-EU template for GitHub, billed from the US: %s',
    (text) => {
      expect(topFor(text)?.id).toBe('it_saas_non_eu')
      expect(topFor(text, 5734)?.id).toBe('it_saas_non_eu')
    },
  )

  it.each(['Microsoft Copilot', 'Microsoft 365 Copilot', 'M365 Copilot', 'COPILOT'])(
    'proposes the EU template for Microsoft Copilot, billed from Ireland: %s',
    (text) => {
      expect(topFor(text)?.id).toBe('it_saas_eu')
      expect(topFor(text, 5734)?.id).toBe('it_saas_eu')
    },
  )

  it('books GitHub Copilot with the basis on 4531 (ruta 22), never 4535 (ruta 21)', () => {
    expect(linesFor(topFor('GitHub Copilot')!)).toEqual([
      { account: '2645', debit: 250, credit: 0, box: 'ruta48' },
      { account: '2614', debit: 0, credit: 250, box: 'ruta30' },
      { account: '4531', debit: 1000, credit: 0, box: 'ruta22' },
      { account: '4598', debit: 0, credit: 1000, box: undefined },
    ])
  })

  it('books Microsoft Copilot with the basis on 4535 (ruta 21)', () => {
    expect(linesFor(topFor('Microsoft 365 Copilot')!)).toEqual([
      { account: '2645', debit: 250, credit: 0, box: 'ruta48' },
      { account: '2614', debit: 0, credit: 250, box: 'ruta30' },
      { account: '4535', debit: 1000, credit: 0, box: 'ruta21' },
      { account: '4598', debit: 0, credit: 1000, box: undefined },
    ])
  })

  it('lists on the non-EU template only vendors the counterpart directory places outside the EU', () => {
    for (const keyword of getTemplateById('it_saas_non_eu')!.keywords) {
      // The directory entry the keyword resolves to: 'github copilot' is GitHub.
      const country = matchSeedText(keyword)?.country
      expect(country, keyword).toBeDefined()
      expect(isEuMemberCountry(country!), keyword).toBe(false)
    }
  })

  it('lets no new vendor from outside the EU onto an EU reverse-charge template', () => {
    // These keywords book ruta 21 today although the directory places the
    // vendor outside the EU. Moving them to it_saas_non_eu waits on an operator
    // call (crm#1028); remove an entry when its keyword moves, never add one.
    const awaitingFounderCall = ['anthropic', 'chatgpt', 'claude', 'cloudflare', 'digitalocean', 'godaddy', 'midjourney', 'openai', 'vercel']
    const outsideEu = new Set(
      DIRECTORY_SEED.filter((e) => e.country && !isEuMemberCountry(e.country)).flatMap((e) => e.patterns),
    )
    const listed = BOOKING_TEMPLATES
      .filter((t) => t.direction === 'expense' && t.vat_treatment === 'reverse_charge' && (t.reverse_charge_supplier_type ?? 'eu_business') === 'eu_business')
      .flatMap((t) => t.keywords.filter((k) => outsideEu.has(k)))
    expect(listed.sort()).toEqual(awaitingFounderCall)
  })

  // crm#1498: card rows from sellers abroad were proposed with Swedish moms
  // because the 25 % software template listed them by name, and Google Ads'
  // card text matched only that template's 'google'.
  it.each(['GOOGLE*ADS5845275194,CC GOOGLE.COM,IE', 'GOOGLE *ADS1234', 'Google Ads', 'FACEBK *ABC123'])(
    'proposes reverse charge for online ads billed from Ireland: %s',
    (text) => {
      expect(topFor(text)?.id).toBe('marketing_online_ads_eu')
    },
  )

  it.each(['ADOBE *ADOBE,DUBLIN,IE', 'MICROSOFT-G193484448', 'SLACK T0123', 'DROPBOX*ABC'])(
    'proposes the EU template for software billed from the EU: %s',
    (text) => {
      expect(topFor(text)?.id).toBe('it_saas_eu')
      expect(topFor(text, 5734)?.id).toBe('it_saas_eu')
    },
  )

  it.each(['NOTION LABS', 'FIGMA', 'ATLASSIAN', '1PASSWORD'])(
    'proposes the non-EU template for software billed from outside the EU: %s',
    (text) => {
      expect(topFor(text)?.id).toBe('it_saas_non_eu')
      expect(topFor(text, 5734)?.id).toBe('it_saas_non_eu')
    },
  )

  it('lists on the 25 % software template no vendor the counterpart directory places abroad', () => {
    const abroad = getTemplateById('it_saas_subscription')!.keywords.filter((k) => {
      const country = matchSeedText(k)?.country
      return !!country && country !== 'SE'
    })
    expect(abroad).toEqual([])
  })

  it.each(['LOOPIA AB', 'LOOPIA AB,VASTERAAS,SE', 'BINERO'])(
    'proposes Swedish VAT for a Swedish web host or domain, not reverse charge: %s',
    (text) => {
      const t = topFor(text)!
      expect(t.id).toBe('it_saas_subscription')
      expect(linesFor(t)).toEqual([{ account: '2641', debit: 200, credit: 0, box: 'ruta48' }])
    },
  )

  it('lists no vendor the counterpart directory places in Sweden on a foreign-supplier reverse-charge template', () => {
    const swedish = new Set(DIRECTORY_SEED.filter((e) => e.country === 'SE').flatMap((e) => e.patterns))
    const listed = BOOKING_TEMPLATES
      .filter((t) => t.direction === 'expense' && t.vat_treatment === 'reverse_charge' && t.reverse_charge_supplier_type !== 'swedish_business')
      .flatMap((t) => t.keywords.filter((k) => swedish.has(k)).map((k) => `${t.id}:${k}`))
    expect(listed).toEqual([])
  })
})
