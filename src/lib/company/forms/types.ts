import type { EntityType } from '@/types'

/**
 * What the ledger knows about one legal form. Contract: docs/LEGAL-FORMS.md.
 *
 * A form is data (one object below per form); a capability is the API (a
 * field on that object). Code asks what a company can do and never which
 * form it is, so the fourth form is one more profile, not another sweep of
 * `=== 'aktiebolag'` sites. Every field must have at least two forms that
 * answer it differently; a field every form answers the same way is a
 * constant and does not belong here.
 *
 * The fields describe what THIS PRODUCT does for the form, not what the law
 * says in general. `filings.incomeReturn` is null for a form whose return is
 * not modelled yet, even when the statute names one.
 */
export interface LegalFormProfile {
  /** ISO 3166-1 alpha-2. Fixed until a second country exists; then a key, not a refactor. */
  jurisdiction: 'SE'
  /** DB value and v1 API value. Never renamed. */
  code: EntityType
  /** Statutory Swedish name, shown as-is in both locales. */
  label: string
  /**
   * `NEXT_PUBLIC_*` variable that gates creation while the form is in beta;
   * absent when the form is open to everyone. The read itself lives in
   * lib/company/entity-type.ts because Next.js only inlines a literal
   * `process.env.NEXT_PUBLIC_X` spelling into client bundles.
   */
  creationFlag?: string

  identity: {
    /** Whether the company's org number is the owner's personnummer. */
    orgId: 'personnummer' | 'organisationsnummer'
    /**
     * The company-law act the form is registered under, whose year-end
     * duties the deadline list reminds of: 'ABL' (aktiebolagslagen,
     * 2005:551), 'EFL' (lagen (2018:672) om ekonomiska föreningar, which a
     * bostadsrättsförening also is, BRL 1 kap. 1 §), null for a form under
     * neither. Under EFL that is the ordinarie föreningsstämma (EFL 6 kap.
     * 9 §; BRL 9 kap. 14 §), the årsredovisning to Bolagsverket (ÅRL 8 kap.
     * 3 § 2 and 6 §) and an inkomstdeklaration whatever the income (SFL 30
     * kap. 4 § 1), also where the product does not prepare it.
     */
    companyLaw: 'ABL' | 'EFL' | null
  }
  fiscalYear: {
    /** BFL 3 kap 1 §: a fysisk person is bound to the calendar year. */
    calendarOnly: boolean
  }
  bookkeeping: {
    defaultMethod: 'cash' | 'accrual'
    /** Regelverk label for the 5 000 kr accrual threshold (K1: may stay unperiodised). */
    simplifiedRegelverk: 'K1' | 'K2'
    /**
     * Which column of a booking template the form reads: the base column is
     * written for an enskild firma, `_ab` overrides it for an aktiebolag.
     */
    templateColumn: 'base' | 'ab'
    /**
     * Ledger accounts the form may run its skattekonto on, the default first:
     * 1630 for every form, 2012 (eget kapital) as the alternative for an
     * enskild firma. The company's choice is company_settings.
     * skattekonto_account, read through lib/skatteverket/skattekonto-account.ts.
     */
    skattekontoAccounts: readonly string[]
    /**
     * Whether the company may keep its skattekonto outside the books
     * (company_settings.skattekonto_in_books = false): an enskild firma shares
     * the owner's skattekonto, which also carries the owner's private taxes,
     * and may book only its own payments to and from Skatteverket instead.
     * Read through lib/company/skattekonto-in-books.ts. Absent: the
     * skattekonto always runs in the books.
     */
    skattekontoMayStayOutsideBooks?: boolean
  }
  equity: {
    /** Account the year's net result is closed to. */
    closing: string
    closingName: string
    /** Account the prior year's result is moved to at the next year start; null when the form closes straight into equity. */
    priorYearCarry: string | null
    /**
     * Account earlier years' results are balanced to once the annual meeting
     * has decided (balanserat resultat): AB 2091, förening 2067. An enskild
     * firma keeps them on its equity account.
     */
    retained: string
    /** Whether someone owns the company (egna uttag, aktieägare). A förening has members, not owners. */
    hasOwners: boolean
    /** Money settled with the owner or member: EF 2013/2018, AB 2893, förening 2890. */
    settlement: { withdrawal: string; contribution: string }
    /**
     * Bound equity is member capital (medlemsinsatser 2083, förlagsinsatser
     * 2084, ÅRL 3 kap. 10 b §) rather than aktiekapital 2081.
     */
    memberCapital: boolean
    /**
     * ÅRL 4 kap. 2 § andra stycket: capitalised own development expenditure
     * needs the same amount moved from free equity to a fond för
     * utvecklingsutgifter (2089). Aktiebolag and ekonomisk förening.
     */
    developmentFund: boolean
    /**
     * Fond för yttre underhåll, a bundet post of its own moved only by
     * omföring (K3 38.14-38.15, BRL 9 kap. 5 §): BAS 2088 for a
     * bostadsrättsförening, null for a form without one.
     */
    maintenanceFund: string | null
    /**
     * The company keeps an aktiebok (ABL 5 kap.), with shareholders whose
     * votes decide the verkliga huvudmän: aktiebolag only.
     */
    shareRegister: boolean
  }
  filings: {
    /** The income return the product prepares for the form; null when none is modelled. */
    incomeReturn: 'INK2' | 'NE' | 'INK3' | null
    /**
     * Whether the form's duty to file an inkomstdeklaration depends on its
     * income, so the company answers whether it files one
     * (company_settings.income_return_required): an ideell förening files
     * only above the grundavdrag, or from 200 kronor of taxable income when
     * it is not allmännyttig, or with underlag for fastighetsskatt and the
     * like (SFL 30 kap. 4 § 2-4, tax-free income not counted, 5 §). False: the
     * deadlines take the return as due every year (an aktiebolag or ekonomisk
     * förening files whatever its income, 30 kap. 4 § 1).
     */
    incomeReturnDependsOnIncome: boolean
    /** Whether the year-end books the year's income tax as a liability (AB 2510/8910). */
    booksCurrentTax: boolean
    /** Periodiseringsfond and överavskrivningar proposals in the year-end wizard. */
    corporateTaxDispositions: boolean
    /** Whether the product prepares an årsredovisning for the form. */
    arsredovisning: boolean
    /**
     * Whether the product writes the form's årsredovisning as an ekonomisk
     * förening's under lagen (2018:672) om ekonomiska föreningar: adopted at
     * the föreningsstämma (EFL 6 kap. 9 §), a proposed dividend weighed by
     * EFL 12 kap. 4 §, the förvaltningsberättelse with the member disclosures
     * of ÅRL 6 kap. 3 §, and "föreningen" where the document names the
     * company. False: the aktiebolag wording (årsstämma, ABL 17 kap. 3 §,
     * "bolaget").
     */
    eflArsredovisning: boolean
    /** Frameworks the product offers the form. */
    frameworks: ReadonlyArray<'K1' | 'K2' | 'K3'>
    /** Whether a Bolagsverket iXBRL taxonomy covers the form's årsredovisning (K2 AB only today). */
    ixbrl: boolean
    /**
     * Whether the product's K3 årsredovisning document is built for the form
     * (the mindre aktiebolag's: ABL equity, förvaltningsberättelse and
     * disclosure matrix). False: a K3 report of the form stays a
     * granskningsutkast, never locked and never offered on paper
     * (lib/bokslut/arsredovisning/k3-release.ts).
     */
    k3Document: boolean
    /** A revisor is required whatever the size (EFL 8 kap. 1 §); an AB may opt out below ABL 9 kap. 1 §. */
    auditorAlwaysRequired: boolean
    /**
     * The förenklat årsbokslut (BFL 6 kap. 3 § andra stycket, 6 §) the product
     * prepares for the form, named by the BFN allmänt råd whose uppställningsform
     * it follows; null when none. BFNAR 2006:1 (enskild firma) can join later.
     */
    forenklatArsbokslut: 'BFNAR 2010:1' | null
    /**
     * The provision that has the revisor make a hänvisning to the
     * revisionsberättelse on the årsredovisning (the revisorspåteckning), as
     * the PDF cites it: ABL 9 kap. 28 § for an aktiebolag, 8 kap. 32 § lagen
     * (2018:672) om ekonomiska föreningar for an ekonomisk förening. Null when
     * no statute has the form's revisor make one: the PDF then cites nothing
     * rather than another form's law.
     */
    revisorspateckningLagrum: string | null
    /**
     * When the årsredovisning must hold a kassaflödesanalys (ÅRL 2 kap. 1 §
     * andra stycket): 'always' for a bostadsrättsförening, 'larger' for a
     * form that needs one only as a större företag, null when the product
     * prepares no årsredovisning for the form.
     */
    cashFlowStatement: 'always' | 'larger' | null
    /**
     * The förvaltningsberättelse carries the bostadsrättsförening key ratios
     * for four years (ÅRL 6 kap. 3 a §, K3 38.3-38.11).
     */
    housingKeyRatios: boolean
  }
  payroll: {
    /**
     * Whether an employee may be paid idrottsersättning without skatteavdrag
     * and avgifter below half a prisbasbelopp a year (SAL 2 kap. 19 §, SFL 10
     * kap. 4 § 4): only an ideell förening that promotes sport. Whether this
     * one does is the association's own answer, given per employee.
     */
    sportsCompensation: boolean
  }
  /**
   * Swedish nouns that differ by law, for labels that name the thing on its
   * own. Sentences stay form-neutral ("företaget", "verksamheten"): Swedish
   * gender agreement makes a substituted noun inside a sentence wrong.
   */
  glossary: {
    /** Definite form: "bolaget", "föreningen", "firman". */
    entity: string
    /** Indefinite singular, capitalised as a label: "Ägare", "Medlem". */
    owner: string
    /** The annual meeting, or null when the form has none. */
    meeting: string | null
  }
}

/**
 * A form we are asked for and have scoped but cannot create yet. Shown in
 * the onboarding picker as a stop with "kommer snart", never as a choice.
 */
export interface PlannedLegalForm {
  jurisdiction: 'SE'
  /** Future `EntityType` value; not a member of the union until it ships. */
  code: string
  label: string
  /** Public tracker or PR, when there is one. */
  reference?: string
}
