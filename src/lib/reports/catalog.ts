import type { EntityType } from '@/types'
import type { RangePreset } from './report-range-preset'
import { ENTITY_TYPES, preparesForenklatArsbokslut } from '@/lib/company/entity-type'

/**
 * Single source of truth for the reports surface.
 *
 * One descriptor per report drives every entry point: the report-library
 * landing (`ReportLibrary`), the "Senast öppnade" recent shelf, the focused
 * report route (`/reports/[slug]` via `FocusedReport`), and the command-palette
 * "Visa rapport" jumps. Adding a report = adding one row here.
 *
 * `labelKey` / `descKey` resolve against the `reports` i18n namespace. The
 * category labels reuse the existing `group_*` keys so statutory terminology is
 * never re-translated.
 */

export type ReportCategory =
  | 'interim'
  | 'year_end'
  | 'tax_vat'
  | 'ledgers'
  | 'reconciliation'
  | 'payroll'
  | 'export'

/**
 * How the report is parameterised:
 * - `fiscal-range`: fiscal period + an optional date sub-range (ReportDateRange)
 * - `fiscal`: fiscal period only
 * - `calendar`: calendar year + monthly/quarterly/yearly period (VAT family):
 *   the deliberate exception to "pick the fiscal year once"
 * - `none`: no period parameter
 */
export type ReportParams = 'fiscal-range' | 'fiscal' | 'calendar' | 'none'

export type ReportExportFormat = 'pdf' | 'xlsx'

export interface ReportDescriptor {
  /** URL slug at /reports/[slug]; also the legacy activeTab id. */
  slug: string
  /** i18n key in the `reports` namespace for the display name. */
  labelKey: string
  /** i18n key in the `reports` namespace for the one-line description. */
  descKey: string
  category: ReportCategory
  /** When set, the report only appears for this entity type. */
  /** Restrict to one legal form or a list of forms; omitted means every form. */
  entityType?: EntityType | readonly EntityType[]
  /** When true, only shown if the company has employees. */
  needsEmployees?: boolean
  /** When true, only shown if the company has a VAT registration in another country, archived ones included. */
  needsVatRegistration?: boolean
  params: ReportParams
  /** On-page export formats handled by the focused view's export menu. */
  exports?: ReportExportFormat[]
  /**
   * External destination. When set, the library/nav links straight here instead
   * of /reports/[slug] (e.g. reports that own their own route, or live elsewhere).
   */
  route?: string
  /**
   * Hidden from the legacy desktop rail; surfaced only on the library landing.
   * Used for reports that were never in the nav (KPI, payroll, archive…).
   */
  libraryOnly?: boolean
  /**
   * Accepts the per-dimension value filter (?dim_no/&dim_code → jsonb @>).
   * P&L-safe reports ONLY: statutory outputs (balance sheet, balansrapport,
   * kassaflöde, årsredovisning, INK2, INK3, NE, VAT, SIE) must never carry this
   * flag; a filtered filing is a wrong filing. The whitelist is pinned by
   * lib/reports/__tests__/dimension-statutory-guard.test.ts.
   */
  dimensions?: boolean
  /**
   * Extra words the library search should match, beyond the translated name
   * and description. For the vocabulary a user brings from another product or
   * from the task they are doing ("verifikat per konto", "kontoanalys"), which
   * is often not the word we chose for the report.
   */
  searchTerms?: string
  /** Only shown when company_settings.dimensions_enabled is true. */
  needsDimensions?: boolean
  /**
   * The window a date-range report opens on until the user picks one for it,
   * remembered apart from the choice the other reports share. Omitted: the
   * shared choice, YTD by default.
   */
  defaultRange?: Exclude<RangePreset, 'custom'>
  /**
   * Nav-promoted page that happens to render in the focused-report shell.
   * Hides the report-library back link and the shell's fiscal-year selector:
   * the view owns all of its period controls.
   */
  standalone?: boolean
  /**
   * The library row is an account picker: choosing an account opens the
   * huvudbok narrowed to it (huvudbokDrilldownHref). `route` is where a
   * direct link to the slug lands.
   */
  picksAccount?: boolean
}

/** All categories shown on the library landing, in order. */
export const LIBRARY_CATEGORIES: ReportCategory[] = [
  'interim',
  'year_end',
  'tax_vat',
  'ledgers',
  'reconciliation',
  'payroll',
  'export',
]

/** Maps a category to its existing `group_*` i18n label key. */
export const CATEGORY_LABEL_KEY: Record<ReportCategory, string> = {
  interim: 'group_interim',
  year_end: 'group_year_end',
  tax_vat: 'group_tax_vat',
  ledgers: 'group_ledgers',
  reconciliation: 'group_reconciliation',
  payroll: 'group_payroll',
  export: 'group_export',
}

export const REPORT_CATALOG: ReportDescriptor[] = [
  // --- Löpande (interim) ---
  {
    slug: 'resultatrapport',
    labelKey: 'name_resultatrapport',
    descKey: 'desc_resultatrapport',
    category: 'interim',
    params: 'fiscal-range',
    exports: ['pdf', 'xlsx'],
    dimensions: true,
  },
  {
    // Resultat per projekt/kostnadsställe: value-as-column P&L matrix over
    // one SIE dimension (Fortnox "Resultatrapport projekt").
    slug: 'dimension-pnl',
    labelKey: 'name_dimension_pnl',
    descKey: 'desc_dimension_pnl',
    category: 'interim',
    params: 'fiscal-range',
    exports: ['xlsx'],
    needsDimensions: true,
  },
  {
    // Resultat across two dimensions (accounted#133): one dimension's values
    // as rows, another's as columns, both tags on the same line. The two
    // dimensions are axes, not a filter, so no `dimensions` flag.
    slug: 'dimension-cross',
    labelKey: 'name_dimension_cross',
    descKey: 'desc_dimension_cross',
    category: 'interim',
    params: 'fiscal-range',
    exports: ['pdf', 'xlsx'],
    needsDimensions: true,
    searchTerms:
      'två dimensioner korstabell pivot matris region kanal projekt kostnadsställe per dimension resultat per region resultat per kanal cross tab two dimensions matrix',
  },
  {
    slug: 'balansrapport',
    labelKey: 'name_balansrapport',
    descKey: 'desc_balansrapport',
    category: 'interim',
    params: 'fiscal-range',
    exports: ['pdf', 'xlsx'],
  },
  {
    slug: 'trial-balance',
    labelKey: 'name_trial_balance',
    descKey: 'desc_trial_balance',
    category: 'interim',
    // A saldobalans per månad or per any date inside the räkenskapsår, as in
    // the systems people come from (crm#1350). generateTrialBalance has
    // taken the range all along; only the report never asked for it.
    params: 'fiscal-range',
    exports: ['xlsx'],
  },
  {
    slug: 'kpi',
    labelKey: 'name_kpi',
    descKey: 'desc_kpi',
    category: 'interim',
    params: 'fiscal',
    route: '/kpi',
    libraryOnly: true,
    dimensions: true,
  },
  {
    // Likviditetsprognos (accounted#136): where the bank balance is heading
    // for 13 ISO weeks, from the open invoices, the payment queue, salaries,
    // the skattekonto and the forecast rows. Looks forward from today rather
    // than over a period, so it owns its route.
    slug: 'likviditetsprognos',
    labelKey: 'name_likviditetsprognos',
    descKey: 'desc_likviditetsprognos',
    category: 'interim',
    params: 'none',
    route: '/reports/likviditetsprognos',
    searchTerms:
      'likviditet likviditetsprognos kassaprognos kassaflödesprognos prognos framåt banksaldo saldo räcker pengarna betalningsförmåga cash forecast liquidity',
  },

  // --- Bokslut (year-end) ---
  {
    // The year-end closing wizard (dispositions, accruals, execute). Owns its
    // route under /bookkeeping; surfaced here so the closing flow is reachable
    // from Rapporter rather than only via the Bokföring header.
    slug: 'year-end-closing',
    labelKey: 'name_year_end_closing',
    descKey: 'desc_year_end_closing',
    category: 'year_end',
    params: 'fiscal',
    route: '/bookkeeping/year-end',
  },
  {
    slug: 'income-statement',
    labelKey: 'name_income_statement',
    descKey: 'desc_income_statement',
    category: 'year_end',
    params: 'fiscal-range',
    exports: ['pdf', 'xlsx'],
    dimensions: true,
  },
  {
    slug: 'balance-sheet',
    labelKey: 'name_balance_sheet',
    descKey: 'desc_balance_sheet',
    category: 'year_end',
    params: 'fiscal-range',
    exports: ['pdf', 'xlsx'],
  },
  {
    slug: 'kassaflodesanalys',
    labelKey: 'name_kassaflodesanalys',
    descKey: 'desc_kassaflodesanalys',
    category: 'year_end',
    params: 'fiscal',
    route: '/reports/kassaflodesanalys',
  },
  {
    slug: 'arsredovisning',
    labelKey: 'name_arsredovisning',
    descKey: 'desc_arsredovisning',
    category: 'year_end',
    entityType: ['aktiebolag', 'ekonomisk_forening'],
    params: 'fiscal',
    route: '/bookkeeping/year-end/arsredovisning',
  },
  {
    // Förenklat årsbokslut (BFNAR 2010:1): shown to the forms whose profile
    // prepares one, read from the capability rather than listed by name.
    // Owns its page in the year-end flow, like the årsredovisning.
    slug: 'forenklat-arsbokslut',
    labelKey: 'name_forenklat_arsbokslut',
    descKey: 'desc_forenklat_arsbokslut',
    category: 'year_end',
    entityType: ENTITY_TYPES.filter((form) => preparesForenklatArsbokslut(form) !== null),
    params: 'fiscal',
    route: '/bookkeeping/year-end/forenklat-arsbokslut',
    searchTerms:
      'förenklat årsbokslut årsbokslut k1 bfnar 2010:1 ideell förening resultaträkning balansräkning styrelse underskrift',
  },

  // --- Skatt & moms (tax & VAT) ---
  {
    slug: 'vat-declaration',
    labelKey: 'name_vat_declaration',
    descKey: 'desc_vat_declaration',
    category: 'tax_vat',
    params: 'calendar',
    exports: ['xlsx'],
    // Promoted to the Skatt & bokslut nav group - reached directly, not via
    // the report library, and it manages its own period selection.
    standalone: true,
  },
  {
    slug: 'periodisk-sammanstallning',
    labelKey: 'name_periodisk_sammanstallning',
    descKey: 'desc_periodisk_sammanstallning',
    category: 'tax_vat',
    params: 'calendar',
  },
  {
    // Built from the webshop orders booked on the OSS accounts
    // (lib/webshop-orders/oss-underlag.ts); the view owns its quarter picker.
    slug: 'oss-underlag',
    labelKey: 'name_oss_underlag',
    descKey: 'desc_oss_underlag',
    category: 'tax_vat',
    params: 'calendar',
    exports: ['xlsx'],
    searchTerms: 'oss one stop shop unionsordningen distansförsäljning eu-moms utländsk moms',
  },
  {
    // What a VAT registration in another country has to declare
    // (lib/vat/registration-report/); the view owns its pickers.
    slug: 'vat-registration',
    labelKey: 'name_vat_registration',
    descKey: 'desc_vat_registration',
    category: 'tax_vat',
    params: 'calendar',
    exports: ['xlsx'],
    needsVatRegistration: true,
    searchTerms:
      'utländsk moms momsregistrering utomlands momsnummer lager nederländerna holland btw aangifte icp frankrike tva ca3 foreign vat return netherlands france',
  },
  {
    slug: 'ne-declaration',
    labelKey: 'name_ne_declaration',
    descKey: 'desc_ne_declaration',
    category: 'tax_vat',
    entityType: 'enskild_firma',
    params: 'fiscal',
  },
  {
    slug: 'ink2-declaration',
    labelKey: 'name_ink2_declaration',
    descKey: 'desc_ink2_declaration',
    category: 'tax_vat',
    entityType: ['aktiebolag', 'ekonomisk_forening'],
    params: 'fiscal',
  },
  {
    // INK3 underlag (#47): the figures an ideell förening types into
    // Skatteverket's e-tjänst. No file is filed from here.
    slug: 'ink3-declaration',
    labelKey: 'name_ink3_declaration',
    descKey: 'desc_ink3_declaration',
    category: 'tax_vat',
    entityType: ['ideell_forening'],
    params: 'fiscal',
    exports: ['pdf'],
    searchTerms:
      'ink3 inkomstdeklaration 3 deklaration förening ink3r ink3s ink3suf räkenskapsschema skattemässiga justeringar särskild uppgift skattefri skattepliktig allmännyttig',
  },

  // --- Huvudböcker (ledgers) ---
  {
    slug: 'huvudbok',
    labelKey: 'name_huvudbok',
    descKey: 'desc_huvudbok',
    category: 'ledgers',
    params: 'fiscal-range',
    exports: ['xlsx'],
    dimensions: true,
    // This is the "show me the verifikat behind account 1930" report, which
    // is what people search for when reconciling before årsredovisningen.
    // Fortnox calls it Kontoanalys, Björn Lundén Kontokontroll.
    searchTerms:
      'verifikat verifikationer per konto kontoanalys kontokort kontohistorik stäm av stämma avstämning ledger account statement vouchers',
  },
  {
    // Kontoanalys under the name people bring from Fortnox: the huvudbok of
    // one account, picked in the library row. No report of its own: the
    // huvudbok already reads one account (?account=, from = to).
    slug: 'kontoanalys',
    labelKey: 'name_kontoanalys',
    descKey: 'desc_kontoanalys',
    category: 'ledgers',
    params: 'fiscal-range',
    exports: ['xlsx'],
    route: '/reports/huvudbok',
    picksAccount: true,
    searchTerms: 'kontoanalys kontokort kontokontroll ett konto verifikat på konto account analysis account statement',
  },
  {
    slug: 'grundbok',
    labelKey: 'name_grundbok',
    descKey: 'desc_grundbok',
    category: 'ledgers',
    params: 'fiscal',
    exports: ['xlsx'],
  },
  {
    slug: 'kundreskontra',
    labelKey: 'name_kundreskontra',
    descKey: 'desc_kundreskontra',
    category: 'ledgers',
    params: 'fiscal',
    exports: ['pdf', 'xlsx'],
  },
  {
    slug: 'supplier-ledger',
    labelKey: 'name_supplier_ledger',
    descKey: 'desc_supplier_ledger',
    category: 'ledgers',
    params: 'fiscal',
    exports: ['pdf', 'xlsx'],
  },

  // --- Avstämning (reconciliation) ---
  {
    slug: 'bank-reconciliation',
    labelKey: 'name_bank_reconciliation',
    descKey: 'desc_bank_reconciliation',
    category: 'reconciliation',
    // Period-scoped like the ledgers: the report page's räkenskapsår selector
    // drives the reconciliation window (issue #751). Was 'none' (periodless),
    // which left the view to host its OWN fiscal-year selector inside a
    // loading-gated action bar: a render deadlock that hung the page on a
    // permanent skeleton (#771).
    //
    // 'fiscal-range' since 2026-08-20: the view used to host its own "Datum
    // från / Datum till" inputs plus a Filtrera button, a second period control
    // competing with the header's räkenskapsår picker (convention 8). It now
    // uses the shared ReportDateRange like every other report, mounted with a
    // full-year default and its own preset memory (see FocusedReport).
    params: 'fiscal-range',
    // 2026-08-25: the bank view was absorbed by /reconciliation (matcher,
    // manual N:1 matching, residual booking, IB tag, move-to-account all live
    // there). The slug stays for old links and the report library; it redirects.
    route: '/reconciliation',
  },

  // --- Lön (payroll) ---
  {
    // Semesterlöneskuld (BFNAR 2016:10): per-employee specification of
    // 2920/2940 as of the fiscal year's end, with the booked balances beside
    // it. The whole year only: the liability is a balance, not a movement.
    slug: 'semesterskuld',
    labelKey: 'name_semesterskuld',
    descKey: 'desc_semesterskuld',
    category: 'payroll',
    needsEmployees: true,
    params: 'fiscal',
    exports: ['pdf', 'xlsx'],
    libraryOnly: true,
    searchTerms:
      'semesterskuld semesterlöneskuld semesterlön semesterdagar sparade dagar upplupna semesterlöner 2920 2940 vacation liability',
  },
  {
    // Lönejournal: per-employee register of booked salary runs (brutto, skatt,
    // netto, avgifter, semesterlöneskuld). Payroll follows the calendar year
    // (inkomstår, AGI), not the räkenskapsår, so the view owns a year and
    // month-range picker like the other calendar reports.
    slug: 'lonejournal',
    labelKey: 'name_lonejournal',
    descKey: 'desc_lonejournal',
    category: 'payroll',
    params: 'calendar',
    exports: ['xlsx'],
    searchTerms:
      'lönejournal lönelista lönesammanställning löneregister bokföringsunderlag lön löner bruttolön nettolön skatteavdrag arbetsgivaravgifter agi avstämning salary journal payroll',
  },

  // --- Export & arkiv: library-only ---
  {
    slug: 'sie-export',
    labelKey: 'name_sie_export',
    descKey: 'desc_sie_export',
    category: 'export',
    params: 'fiscal',
    route: '/export#sie-export',
    libraryOnly: true,
  },
  {
    // Behandlingshistorik (BFL 5 kap. 11 §, BFNAR 2013:2 p. 9.16): the
    // per-räkenskapsår processing history revisorer ask for at bokslut. Lives
    // with export & arkiv like Visma's Bokföring > Rapporter placement; the
    // date sub-range narrows to "what happened between these dates".
    slug: 'behandlingshistorik',
    labelKey: 'name_behandlingshistorik',
    descKey: 'desc_behandlingshistorik',
    category: 'export',
    params: 'fiscal-range',
    // A year of a busy company is ~100 000 events: the page opens on the
    // current month, and the whole year stays one choice away (and in the
    // PDF and XLSX exports).
    defaultRange: 'this_month',
    exports: ['pdf', 'xlsx'],
    libraryOnly: true,
    searchTerms:
      'behandlingshistorik audit trail audit log händelselogg ändringslogg logg historik vem gjorde vad processing history revision systemdokumentation',
  },
  {
    // Bokslutsbilagor (Reko 140/760/765): the pärm per räkenskapsår, one
    // bilaga per balance account as of the balansdag with balances, the
    // specification or stated balance, the sign-off and the underlag files.
    // Whole period only: a bilaga is per balansdag, not per date range.
    slug: 'bokslutsbilagor',
    labelKey: 'name_bokslutsbilagor',
    descKey: 'desc_bokslutsbilagor',
    category: 'export',
    params: 'fiscal',
    exports: ['pdf'],
    libraryOnly: true,
    searchTerms:
      'bokslutsbilagor bilagor bilaga bokslutspärm pärm avstämning avstämningar underlag signering reko balanskonton specifikation kontoutdrag engagemangsbesked checklista',
  },
  {
    // Systemdokumentation (BFL 5 kap. 11 §, BFNAR 2013:2 kap. 9): how the
    // company's bookkeeping is organised, generated from its configuration
    // for one räkenskapsår. Sits with behandlingshistorik, its sibling in
    // the same paragraph of the law.
    slug: 'systemdokumentation',
    labelKey: 'name_systemdokumentation',
    descKey: 'desc_systemdokumentation',
    category: 'export',
    params: 'fiscal',
    exports: ['pdf'],
    libraryOnly: true,
    searchTerms:
      'systemdokumentation samlingsplan kontoplan verifikationsserier behandlingsregler delsystem bfnar 2013:2 systemdokument revisor dokumentation bokföringssystem',
  },
]

/** Reports that take a fiscal period + optional date sub-range. */
export const DATE_RANGE_SLUGS: ReadonlySet<string> = new Set(
  REPORT_CATALOG.filter((r) => r.params === 'fiscal-range').map((r) => r.slug),
)

/** Reports that accept the per-dimension value filter (mounts DimensionFilter). */
export const DIMENSION_FILTER_SLUGS: ReadonlySet<string> = new Set(
  REPORT_CATALOG.filter((r) => r.dimensions).map((r) => r.slug),
)

export function getReport(slug: string): ReportDescriptor | undefined {
  return REPORT_CATALOG.find((r) => r.slug === slug)
}

export function reportAppliesToForm(
  gate: EntityType | readonly EntityType[],
  entityType: EntityType | undefined,
): boolean {
  if (entityType === undefined) return false
  return Array.isArray(gate) ? gate.includes(entityType) : gate === entityType
}

function isVisible(
  r: ReportDescriptor,
  entityType?: EntityType,
  hasEmployees?: boolean,
  dimensionsEnabled?: boolean,
  hasVatRegistration?: boolean,
): boolean {
  if (r.entityType && !reportAppliesToForm(r.entityType, entityType)) return false
  if (r.needsEmployees && !hasEmployees) return false
  if (r.needsDimensions && !dimensionsEnabled) return false
  if (r.needsVatRegistration && !hasVatRegistration) return false
  return true
}

export interface ReportSection {
  category: ReportCategory
  labelKey: string
  items: ReportDescriptor[]
}

/** Grouped reports for the library landing (includes everything visible). */
export function getLibrarySections(
  entityType?: EntityType,
  hasEmployees?: boolean,
  dimensionsEnabled?: boolean,
  hasVatRegistration?: boolean,
): ReportSection[] {
  return LIBRARY_CATEGORIES.map((category) => ({
    category,
    labelKey: CATEGORY_LABEL_KEY[category],
    items: REPORT_CATALOG.filter(
      (r) => r.category === category && isVisible(r, entityType, hasEmployees, dimensionsEnabled, hasVatRegistration),
    ),
  })).filter((s) => s.items.length > 0)
}

/**
 * Token-AND match used by the report library's search box.
 *
 * Every whitespace-separated token in the query must appear somewhere in the
 * haystack, so narrowing words keep narrowing. Case- and diacritic-insensitive
 * so "stam av" finds "stäm av" and a Swedish keyboard is not required.
 */
export function reportMatchesQuery(haystack: string, query: string): boolean {
  const tokens = fold(query).split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const hay = fold(haystack)
  return tokens.every((token) => hay.includes(token))
}

function fold(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
}
