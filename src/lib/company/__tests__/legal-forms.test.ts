import { afterEach, describe, expect, it, vi } from 'vitest'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { LEGAL_FORMS, PLANNED_LEGAL_FORMS } from '@/lib/company/forms'
import type { LegalFormProfile } from '@/lib/company/forms'
import type { EntityType } from '@/types'
import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS_SV,
  UnknownEntityTypeError,
  booksCurrentTax,
  cashFlowStatementRequirement,
  companyLaw,
  creationFlagReader,
  filesIncomeReturn,
  fiscalYearLockedToCalendar,
  hasK3ArsredovisningDocument,
  hasOwners,
  incomeReturnDependsOnIncome,
  isEntityTypeCreatable,
  keepsShareRegister,
  legalFormGlossary,
  legalFormProfile,
  maintenanceFundAccount,
  paysSportsCompensation,
  plannedLegalForms,
  preparesForenklatArsbokslut,
  requiresHousingKeyRatios,
  supportsAccountingFramework,
  supportsCorporateTaxDispositions,
  templateAccountForForm,
  usesInk2,
  usesPersonnummerAsOrgNumber,
  writesArsredovisningUnderEfl,
} from '@/lib/company/entity-type'
import { skattekontoMayStayOutsideBooks } from '@/lib/company/skattekonto-in-books'

const forms = [...ENTITY_TYPES]
const basNumbers = new Set(BAS_REFERENCE.map((a) => a.account_number))

/** Leaf capability fields, dotted, in the order they appear on the profile. */
function leaves(profile: LegalFormProfile): Record<string, unknown> {
  return {
    'identity.orgId': profile.identity.orgId,
    'identity.companyLaw': profile.identity.companyLaw,
    'fiscalYear.calendarOnly': profile.fiscalYear.calendarOnly,
    'bookkeeping.defaultMethod': profile.bookkeeping.defaultMethod,
    'bookkeeping.simplifiedRegelverk': profile.bookkeeping.simplifiedRegelverk,
    'bookkeeping.templateColumn': profile.bookkeeping.templateColumn,
    'bookkeeping.skattekontoAccounts': JSON.stringify(profile.bookkeeping.skattekontoAccounts),
    'bookkeeping.skattekontoMayStayOutsideBooks': profile.bookkeeping.skattekontoMayStayOutsideBooks ?? false,
    'equity.closing': profile.equity.closing,
    'equity.priorYearCarry': profile.equity.priorYearCarry,
    'equity.retained': profile.equity.retained,
    'equity.hasOwners': profile.equity.hasOwners,
    'equity.settlement': JSON.stringify(profile.equity.settlement),
    'equity.memberCapital': profile.equity.memberCapital,
    'equity.maintenanceFund': profile.equity.maintenanceFund,
    'equity.shareRegister': profile.equity.shareRegister,
    'filings.incomeReturn': profile.filings.incomeReturn,
    'filings.incomeReturnDependsOnIncome': profile.filings.incomeReturnDependsOnIncome,
    'filings.booksCurrentTax': profile.filings.booksCurrentTax,
    'filings.corporateTaxDispositions': profile.filings.corporateTaxDispositions,
    'filings.arsredovisning': profile.filings.arsredovisning,
    'filings.frameworks': JSON.stringify(profile.filings.frameworks),
    'filings.ixbrl': profile.filings.ixbrl,
    'filings.k3Document': profile.filings.k3Document,
    'filings.auditorAlwaysRequired': profile.filings.auditorAlwaysRequired,
    'filings.forenklatArsbokslut': profile.filings.forenklatArsbokslut,
    'filings.revisorspateckningLagrum': profile.filings.revisorspateckningLagrum,
    'filings.cashFlowStatement': profile.filings.cashFlowStatement,
    'filings.housingKeyRatios': profile.filings.housingKeyRatios,
    'payroll.sportsCompensation': profile.payroll.sportsCompensation,
  }
}

describe('legal forms: the registry', () => {
  it('has one profile per form, keyed by its own code, all Swedish', () => {
    for (const form of forms) {
      expect(LEGAL_FORMS[form].code).toBe(form)
      expect(LEGAL_FORMS[form].jurisdiction).toBe('SE')
      expect(legalFormProfile(form)).toBe(LEGAL_FORMS[form])
    }
    expect(ENTITY_TYPE_LABELS_SV).toEqual({
      enskild_firma: 'Enskild firma',
      aktiebolag: 'Aktiebolag',
      ideell_forening: 'Ideell förening',
      ekonomisk_forening: 'Ekonomisk förening',
      bostadsrattsforening: 'Bostadsrättsförening',
    })
  })

  it('refuses a corrupt form at runtime', () => {
    expect(() => legalFormProfile('handelsbolag' as never)).toThrow(UnknownEntityTypeError)
  })

  it('names only accounts that exist in the BAS reference', () => {
    for (const form of forms) {
      const { closing, priorYearCarry, settlement, maintenanceFund } = LEGAL_FORMS[form].equity
      const named = [closing, priorYearCarry, settlement.withdrawal, settlement.contribution, maintenanceFund].filter(
        (n): n is string => n !== null,
      )
      for (const account of named) {
        expect(basNumbers.has(account), `${form}: ${account} is not a BAS reference account`).toBe(true)
      }
    }
  })

  it('has no field every form answers the same way (that would be a constant, not a capability)', () => {
    const perForm = forms.map((form) => leaves(LEGAL_FORMS[form]))
    for (const key of Object.keys(perForm[0])) {
      const answers = new Set(perForm.map((p) => JSON.stringify(p[key])))
      expect(answers.size, `${key} is identical for every form`).toBeGreaterThan(1)
    }
  })

  it('has a flag reader for every profile that declares a creation flag', () => {
    for (const form of forms) {
      const { creationFlag } = LEGAL_FORMS[form]
      if (!creationFlag) continue
      expect(creationFlagReader(creationFlag), `${form}: no reader for ${creationFlag}`).toBeTypeOf('function')
    }
  })

  it('lists planned forms that are not creatable yet, with labels', () => {
    expect(plannedLegalForms()).toBe(PLANNED_LEGAL_FORMS)
    for (const planned of PLANNED_LEGAL_FORMS) {
      expect(forms).not.toContain(planned.code)
      expect(planned.label.length).toBeGreaterThan(0)
      expect(planned.jurisdiction).toBe('SE')
    }
  })
})

describe('legal forms: capability readers', () => {
  it('report the filing capabilities of each form', () => {
    expect(filesIncomeReturn('aktiebolag')).toBe('INK2')
    expect(filesIncomeReturn('enskild_firma')).toBe('NE')
    expect(filesIncomeReturn('ideell_forening')).toBe('INK3')
    // SFL 30 kap. 4 §: an ideell förening files only as its income says
    // (2-4); an aktiebolag or ekonomisk förening whatever its income (1).
    expect(incomeReturnDependsOnIncome('ideell_forening')).toBe(true)
    for (const form of ['aktiebolag', 'ekonomisk_forening', 'bostadsrattsforening', 'enskild_firma'] as const) {
      expect(incomeReturnDependsOnIncome(form), form).toBe(false)
    }
    expect(booksCurrentTax('aktiebolag')).toBe(true)
    expect(booksCurrentTax('ideell_forening')).toBe(false)
    expect(supportsCorporateTaxDispositions('aktiebolag')).toBe(true)
    expect(supportsCorporateTaxDispositions('enskild_firma')).toBe(false)
    expect(supportsCorporateTaxDispositions('ideell_forening')).toBe(false)
    expect(supportsAccountingFramework('aktiebolag', 'K3')).toBe(true)
    expect(supportsAccountingFramework('ideell_forening', 'K2')).toBe(false)
    expect(supportsAccountingFramework('ideell_forening', 'K1')).toBe(true)
  })

  it('give a bostadsrättsförening K3 only, an always-required kassaflödesanalys, the 6:3 a key ratios and its fund', () => {
    expect(supportsAccountingFramework('bostadsrattsforening', 'K3')).toBe(true)
    expect(supportsAccountingFramework('bostadsrattsforening', 'K2')).toBe(false)
    expect(cashFlowStatementRequirement('bostadsrattsforening')).toBe('always')
    expect(cashFlowStatementRequirement('aktiebolag')).toBe('larger')
    expect(cashFlowStatementRequirement('enskild_firma')).toBeNull()
    expect(requiresHousingKeyRatios('bostadsrattsforening')).toBe(true)
    // The K3 document is the aktiebolag's: kapitel 38 is not in it yet.
    expect(hasK3ArsredovisningDocument('bostadsrattsforening')).toBe(false)
    expect(hasK3ArsredovisningDocument('ekonomisk_forening')).toBe(false)
    expect(hasK3ArsredovisningDocument('aktiebolag')).toBe(true)
    expect(requiresHousingKeyRatios('ekonomisk_forening')).toBe(false)
    expect(maintenanceFundAccount('bostadsrattsforening')).toBe('2088')
    expect(maintenanceFundAccount('aktiebolag')).toBeNull()
    // Not modelled yet: no income return, no tax booking, no dispositions.
    expect(filesIncomeReturn('bostadsrattsforening')).toBeNull()
    expect(booksCurrentTax('bostadsrattsforening')).toBe(false)
    expect(supportsCorporateTaxDispositions('bostadsrattsforening')).toBe(false)
    expect(hasOwners('bostadsrattsforening')).toBe(false)
  })

  it('name the company-law act each form is registered under; a bostadsrättsförening is an ekonomisk förening (BRL 1 kap. 1 §)', () => {
    expect(companyLaw('aktiebolag')).toBe('ABL')
    expect(companyLaw('ekonomisk_forening')).toBe('EFL')
    expect(companyLaw('bostadsrattsforening')).toBe('EFL')
    expect(companyLaw('enskild_firma')).toBeNull()
    expect(companyLaw('ideell_forening')).toBeNull()
  })

  it('prepare the förenklat årsbokslut only where an allmänt råd for it is modelled', () => {
    expect(preparesForenklatArsbokslut('ideell_forening')).toBe('BFNAR 2010:1')
    expect(preparesForenklatArsbokslut('aktiebolag')).toBeNull()
    expect(preparesForenklatArsbokslut('ekonomisk_forening')).toBeNull()
    // BFNAR 2006:1 for the enskild firma is not built yet.
    expect(preparesForenklatArsbokslut('enskild_firma')).toBeNull()
  })

  it('offer idrottsersättning to an ideell förening only (SAL 2 kap. 19 §)', () => {
    expect(forms.filter((form) => paysSportsCompensation(form))).toEqual(['ideell_forening'])
    expect(paysSportsCompensation(null)).toBe(false)
    expect(paysSportsCompensation('handelsbolag')).toBe(false)
  })

  it('know that a förening has members, not owners', () => {
    expect(hasOwners('enskild_firma')).toBe(true)
    expect(hasOwners('aktiebolag')).toBe(true)
    expect(hasOwners('ideell_forening')).toBe(false)
    expect(legalFormGlossary('ideell_forening')).toEqual({ entity: 'föreningen', owner: 'Medlem', meeting: 'årsmöte' })
    expect(legalFormGlossary('enskild_firma').meeting).toBeNull()
  })

  it('resolve a template account per form exactly as before the profiles', () => {
    // EF reads the base column, AB the override, a förening the base column
    // with owner accounts translated to its member settlement account.
    expect(templateAccountForForm('enskild_firma', '2013', '2893')).toBe('2013')
    expect(templateAccountForForm('aktiebolag', '2013', '2893')).toBe('2893')
    expect(templateAccountForForm('aktiebolag', '6991', undefined)).toBe('6991')
    expect(templateAccountForForm('ideell_forening', '2013', '2893')).toBe('2890')
    expect(templateAccountForForm('ideell_forening', '2018', undefined)).toBe('2890')
    expect(templateAccountForForm('ideell_forening', '6991', '6991')).toBe('6991')
    expect(templateAccountForForm('ideell_forening', undefined, undefined)).toBeUndefined()
  })
})

describe('legal forms: the capabilities the former literal call sites read', () => {
  // Each column replaced an `entity_type === '<form>'` at a call site. The
  // expected row per form is what that literal answered, so a form's
  // behaviour did not move when the site started reading the profile.
  const expected: Record<EntityType, {
    eflArsredovisning: boolean
    filesNe: boolean
    underAbl: boolean
    calendarOnly: boolean
    personnummer: boolean
    shareRegister: boolean
    k3Document: boolean
    offersK2: boolean
    ink2: boolean
    sharesOwnersSkattekonto: boolean
  }> = {
    aktiebolag: { eflArsredovisning: false, filesNe: false, underAbl: true, calendarOnly: false, personnummer: false, shareRegister: true, k3Document: true, offersK2: true, ink2: true, sharesOwnersSkattekonto: false },
    enskild_firma: { eflArsredovisning: false, filesNe: true, underAbl: false, calendarOnly: true, personnummer: true, shareRegister: false, k3Document: false, offersK2: false, ink2: false, sharesOwnersSkattekonto: true },
    ideell_forening: { eflArsredovisning: false, filesNe: false, underAbl: false, calendarOnly: false, personnummer: false, shareRegister: false, k3Document: false, offersK2: false, ink2: false, sharesOwnersSkattekonto: false },
    ekonomisk_forening: { eflArsredovisning: true, filesNe: false, underAbl: false, calendarOnly: false, personnummer: false, shareRegister: false, k3Document: false, offersK2: true, ink2: true, sharesOwnersSkattekonto: false },
    // eflArsredovisning stays false: the skills do not settle whether its
    // årsredovisning takes the EFL wording, so it keeps the one it had.
    bostadsrattsforening: { eflArsredovisning: false, filesNe: false, underAbl: false, calendarOnly: false, personnummer: false, shareRegister: false, k3Document: false, offersK2: false, ink2: false, sharesOwnersSkattekonto: false },
  }

  it.each(forms)('%s answers each as the literal did', (form) => {
    expect({
      eflArsredovisning: writesArsredovisningUnderEfl(form),
      filesNe: filesIncomeReturn(form) === 'NE',
      underAbl: companyLaw(form) === 'ABL',
      calendarOnly: fiscalYearLockedToCalendar(form),
      personnummer: usesPersonnummerAsOrgNumber(form),
      shareRegister: keepsShareRegister(form),
      k3Document: hasK3ArsredovisningDocument(form),
      offersK2: supportsAccountingFramework(form, 'K2'),
      ink2: usesInk2(form),
      sharesOwnersSkattekonto: skattekontoMayStayOutsideBooks(form),
    }).toEqual(expected[form])
  })

  it('reads an unset or corrupt stored form as the aktiebolag wording of the årsredovisning', () => {
    expect(writesArsredovisningUnderEfl('unknown')).toBe(false)
    expect(writesArsredovisningUnderEfl(null)).toBe(false)
    expect(writesArsredovisningUnderEfl(undefined)).toBe(false)
  })
})

describe('legal forms: creation gate reads the profile flag', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('opens a flagged form only when its variable is on', () => {
    vi.stubEnv('NEXT_PUBLIC_IDEELL_FORENING_ENABLED', '')
    expect(isEntityTypeCreatable('ideell_forening')).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_IDEELL_FORENING_ENABLED', 'true')
    expect(isEntityTypeCreatable('ideell_forening')).toBe(true)
    expect(isEntityTypeCreatable('aktiebolag')).toBe(true)
  })

  it('keeps bostadsrättsförening closed until its flag is on', () => {
    vi.stubEnv('NEXT_PUBLIC_BOSTADSRATTSFORENING_ENABLED', '')
    expect(isEntityTypeCreatable('bostadsrattsforening')).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_BOSTADSRATTSFORENING_ENABLED', 'true')
    expect(isEntityTypeCreatable('bostadsrattsforening')).toBe(true)
  })
})
