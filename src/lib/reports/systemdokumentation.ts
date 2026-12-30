/**
 * Systemdokumentation generator (BFL 5 kap. 11 §, BFNAR 2013:2 kap. 9).
 *
 * BFNAR 2013:2 p. 9.2-9.15 asks every bokföringsskyldig for a description
 * of the bookkeeping system: kontoplan, samlingsplan (delsystem and their
 * flows), verifikationsnummerserier, behandlingsregler, access, backup and
 * integrations. All of that is configuration this system already holds, so
 * the document is derived from it rather than typed by the customer: the
 * loader reads the company's rows, the builder (pure) turns them into the
 * report, and the same rule texts feed the archive's JSON (system-rules.ts).
 *
 * The builder is pure and the loader tolerates a missing optional source
 * (an integration table that errors is reported as not connected, with a
 * warning), because a systemdokumentation that fails to render over one
 * side table would leave the customer with nothing.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { AccountingFramework, AccountingMethod, CompanyRole, EntityType, JournalEntrySourceType, MomsPeriod, WebshopStoreSettings } from '@/types'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { providerBalanceLedger } from '@/lib/cash-accounts/provider-balance-read'
import { getBranding } from '@/lib/branding/service'
import { flagEnabled, isSelfHosted } from '@/lib/env/public-flags'
import { STANDARD_VOUCHER_SERIES_MAP, isVoucherSeriesLetter, resolveDefaultSeriesForSource, voucherSeriesLabel, type VoucherSeriesMap } from '@/lib/bookkeeping/voucher-series-resolver'
import { cashAccountSeriesOverride } from '@/lib/bookkeeping/cash-account-voucher-series'
import { readReceiptVoucherSeries } from '@/lib/bookkeeping/receipt-voucher-series'
import { CASH_PARTIAL_FIRST_DESCRIPTION } from '@/lib/bookkeeping/invoice-lines'
import { readCollectionsEnv } from '@/lib/collections/flags'
import { customerLossEnabled } from '@/lib/env/customer-loss-switch'
import { counterpartySetoffEnabled } from '@/lib/env/counterparty-setoff-switch'
import { cashPartialPaymentsEnabled } from '@/lib/env/cash-partial-payments-switch'
import { API_KEY_SCOPES } from '@/lib/auth/scope-catalog'
import {
  ARCHIVE_RULES,
  BEHANDLINGSHISTORIK_RULES,
  CASH_PARTIAL_PAYMENT_RULE,
  CORRECTION_AND_LOCK_RULES,
  COUNTERPARTY_SETOFF_RULE,
  EU_GOODS_REGISTRATION_DATE_RULE,
  INVOICE_NUMBER_RULES,
  KONTANTMETOD_CUTOFF_RULES,
  KONTANTMETOD_EU_GOODS_RULE,
  EXTERNAL_INVOICE_TOTAL_RULE,
  ROUNDED_INVOICE_TOTAL_RULE,
  vacationLiabilityRuleText,
  SIE_IMPORT_RULES,
  SUPPLIER_INVOICE_ROUNDING_RULES,
  SUPPLIER_PAYMENT_RULES,
  VOUCHER_SERIES_RULES,
} from './system-rules'
import type {
  SystemdokumentationAccount,
  SystemdokumentationApiKey,
  SystemdokumentationDelsystem,
  SystemdokumentationIntegration,
  SystemdokumentationReport,
  SystemdokumentationRule,
} from './systemdokumentation-types'

const log = createLogger('reports/systemdokumentation')

export interface SystemdokumentationSettingsRow {
  entity_type: EntityType | null
  accounting_method: AccountingMethod | null
  moms_period: MomsPeriod | null
  vat_registered: boolean | null
  pays_salaries: boolean | null
  fiscal_year_start_month: number | null
  bookkeeping_locked_through: string | null
  auto_lock_period_days: number | null
  default_voucher_series: string | null
  default_voucher_series_per_source_type: Partial<Record<string, string>> | null
  voucher_series_labels: Partial<Record<string, string>> | null
  ore_rounding: boolean | null
  dimensions_enabled: boolean | null
  recurring_invoices_enabled: boolean | null
  invoice_payment_links_enabled: boolean | null
  salary_vacation_liability_method?: string | null
  salary_calculation_policy?: unknown
}

export interface SystemdokumentationPeriodRow {
  id: string
  name: string
  period_start: string
  period_end: string
  is_closed: boolean
  locked_at: string | null
}

export interface SystemdokumentationApiKeyRow {
  name: string
  key_prefix: string
  user_id: string
  scopes: string[] | null
  created_at: string
  last_used_at: string | null
  unattended_commit_limit: number | string | null
}

/** Which integrations the company has connected, as the loader found them. */
export interface SystemdokumentationConnections {
  bank: boolean
  skatteverket: boolean
  peppol: boolean
  stripe: boolean
  shopify: boolean
  woocommerce: boolean
  nyehandel: boolean
  zettle: boolean
  whatsapp: boolean
  email_inbox: boolean
  cloud_backup: boolean
}

/**
 * The company's live collections connection (collection_connections), when it
 * has one: the provider's name as stored at activation and the rules the
 * system applies through it.
 */
export interface SystemdokumentationCollections {
  display_name: string
  state: 'connecting' | 'needs_setup' | 'active' | 'disconnected'
  minimum_amount: number | string
  default_start_step: 'reminder' | 'collection'
  reminder_fee_terms_since: string | null
  late_interest_percent: number | string | null
  late_interest_agreed_since: string | null
  clearing_account: string
  payout_account: string
  auto_book_collected_payments: boolean
  auto_book_settlements: boolean
}

/**
 * Booking rules that wait behind an installation switch, and whether the
 * company's books hold vouchers only those rules write. The document
 * describes such a rule, and lists the series of its source type, while its
 * switch is on or once its vouchers exist: a series that was used stays
 * described after the switch is turned off.
 */
export interface SystemdokumentationSwitchedRules {
  /** CASH_PARTIAL_PAYMENTS_ENABLED, COLLECTIONS_ENABLED, CUSTOMER_LOSS_ENABLED, COUNTERPARTY_SETOFF_ENABLED. */
  switches: { cashPartialPayments: boolean; collections: boolean; customerLoss: boolean; counterpartySetoff?: boolean }
  /** Pro-rata part payment vouchers, collections payout vouchers, kundförlust vouchers, kvittning vouchers. */
  vouchers: { cashPartialPayments: boolean; collectionSettlement: boolean; customerLoss: boolean; counterpartySetoff?: boolean }
}

const NO_SWITCHED_RULES: SystemdokumentationSwitchedRules = {
  switches: { cashPartialPayments: false, collections: false, customerLoss: false, counterpartySetoff: false },
  vouchers: { cashPartialPayments: false, collectionSettlement: false, customerLoss: false, counterpartySetoff: false },
}

/** Everything the pure builder needs; the loader fills it from the database. */
export interface SystemdokumentationFacts {
  company: { name: string | null; org_number: string | null; accounting_framework: AccountingFramework | null }
  settings: SystemdokumentationSettingsRow | null
  period: SystemdokumentationPeriodRow
  accounts: SystemdokumentationAccount[]
  sequences: { voucher_series: string; last_number: number }[]
  cashAccounts: { name: string | null; ledger_account: string; voucher_series: string | null; source: string | null; enabled: boolean }[]
  /** The series for vouchers whose underlag is a receipt (company_settings.receipt_voucher_series); absent or null when blank. */
  receiptSeries?: string | null
  /** The account the Stripe balance books on: 1686 unless the company chose another (lib/cash-accounts/provider-balance.ts). */
  stripeBalanceLedger: string
  /** The webshop stores' settings; absent: no store has any. */
  webshopStores?: Pick<WebshopStoreSettings, 'platform' | 'store_scope' | 'payment_method_account_map'>[]
  members: { user_id: string; role: CompanyRole; joined_at: string }[]
  apiKeys: SystemdokumentationApiKeyRow[]
  dimensions: { name: string }[]
  connections: SystemdokumentationConnections
  /** Reminders and debt collection through a provider; absent or null when the company has no live connection. */
  collections?: SystemdokumentationCollections | null
  /** Rules behind an installation switch; absent: every switch off and none of their vouchers. */
  switchedRules?: SystemdokumentationSwitchedRules
  /** user id -> display label (e-mail or name). */
  labels: Map<string, string>
  env: {
    appName: string
    appUrl: string
    hosted: boolean
    mfaRequired: boolean
    appVersion: string | null
    generatedAt: string
  }
}

export interface SystemdokumentationOptions {
  /** Resolves user ids to e-mail/name labels (service-role lookup on profiles). */
  resolveUserLabels?: (userIds: string[]) => Promise<Map<string, string>>
  /**
   * Service-role client for `api_keys`, whose RLS is self-only. The document
   * lists the active keys bound to THIS company and held by its members: a
   * byrå member's key for another client is that client's business. Omitted: the key list is empty.
   */
  serviceClient?: Pick<SupabaseClient, 'from'>
  appVersion?: string | null
  now?: Date
}

/** Swedish labels for the journal source types, in the order the document lists them. */
export const SOURCE_TYPE_LABELS_SV: Readonly<Record<JournalEntrySourceType, string>> = {
  manual: 'Manuell verifikation',
  bank_transaction: 'Banktransaktion',
  inbox_item: 'Underlag från inkorgen',
  invoice_created: 'Kundfaktura',
  credit_note: 'Kreditfaktura till kund',
  reminder_fee: 'Påminnelseavgift',
  invoice_paid: 'Kundbetalning',
  invoice_cash_payment: 'Kundfaktura bokförd vid betalning',
  rot_rut_payout: 'ROT/RUT-utbetalning från Skatteverket',
  rot_rut_reclaim: 'Nekat ROT/RUT-avdrag',
  customer_loss: 'Kundförlust (befarad, konstaterad, återvunnen)',
  counterparty_setoff: 'Kvittning kund-/leverantörsfaktura',
  rot_rut_reclassification: 'Omföring av ROT/RUT-avdrag på migrerad faktura',
  supplier_invoice_registered: 'Leverantörsfaktura',
  supplier_credit_note: 'Kreditfaktura från leverantör',
  supplier_invoice_paid: 'Leverantörsbetalning',
  supplier_invoice_cash_payment: 'Leverantörsfaktura bokförd vid betalning',
  supplier_invoice_privately_paid: 'Leverantörsfaktura betald privat',
  salary_payment: 'Lön',
  accrual: 'Periodisering',
  webshop_order: 'Webbutiksorder',
  pos_daily_sales: 'Dagskassa från kassasystem',
  spend_item: 'Kortköp eller utlägg från utgiftsplattform',
  stripe_payout: 'Stripe-utbetalning',
  collection_settlement: 'Utbetalning från inkassobolaget',
  expense_claim: 'Utlägg',
  expense_payout: 'Utbetalning av utlägg',
  vat_settlement: 'Momsredovisning',
  currency_revaluation: 'Valutaomvärdering',
  opening_balance: 'Ingående balans',
  year_end: 'Årsbokslut',
  result_appropriation: 'Omföring av föregående års resultat',
  import: 'Import',
  system: 'System',
  tax_account: 'Skattekonto',
  storno: 'Storno',
  correction: 'Rättelse',
}

const HOSTED_APP_URL_HINT = 'app.accounted.se'

function seriesLabel(letter: string, labels: Partial<Record<string, string>> | null | undefined): string {
  return voucherSeriesLabel(letter, labels ?? undefined) || 'Egen serie'
}

function scopeLabel(scope: string): string {
  const entry = (API_KEY_SCOPES as Record<string, { label?: string } | undefined>)[scope]
  return entry?.label ?? scope
}

function toNumber(value: number | string | null): number | null {
  if (value == null) return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

/** Pure: the report from the loaded facts. */
export function buildSystemdokumentation(facts: SystemdokumentationFacts): SystemdokumentationReport {
  const s = facts.settings
  const labels = s?.voucher_series_labels ?? null
  const label = (id: string) => facts.labels.get(id) ?? id

  const classCounts = new Map<number, number>()
  for (const a of facts.accounts) {
    if (a.account_class == null) continue
    classCounts.set(a.account_class, (classCounts.get(a.account_class) ?? 0) + 1)
  }

  const c = facts.connections
  const paysSalaries = s?.pays_salaries === true
  const delsystem: SystemdokumentationDelsystem[] = [
    { key: 'kundfakturering', label: 'Kundfakturering', description: 'Utgående fakturor med momssats per rad, kreditfakturor och påminnelser; e-faktura via Peppol när det är anslutet', kontering: 'Debet 1510, kredit 30xx och 26xx', active: true },
    { key: 'kundbetalningar', label: 'Kundbetalningar', description: 'Inbetalningar mot kundfakturor, från bankfeed eller registrerade manuellt', kontering: 'Debet 1930 (eller annat likvidkonto), kredit 1510', active: true },
    { key: 'leverantorsfakturor', label: 'Leverantörsfakturor', description: 'Inkommande fakturor från dokumentinkorgen, uppladdning eller Peppol; registrering och betalning', kontering: 'Debet kostnadskonto och 2641, kredit 2440', active: true },
    { key: 'leverantorsbetalningar', label: 'Leverantörsbetalningar', description: 'Utbetalningar mot leverantörsfakturor', kontering: 'Debet 2440, kredit 1930', active: true },
    { key: 'bank', label: 'Banktransaktioner', description: 'Synkroniserade via PSD2 (Enable Banking) eller importerade bankfiler; konteras via regler och mallar efter granskning', kontering: 'Enligt kategoriseringsregel eller konteringsmall', active: c.bank },
    { key: 'underlag', label: 'Kvitto- och underlagshantering', description: 'Uppladdade, inmejlade eller via WhatsApp inskickade underlag, maskinellt avlästa och kopplade till verifikat', kontering: 'Efter granskning', active: true },
    { key: 'loner', label: 'Löner', description: 'Lönekörningar, lönespecifikationer och arbetsgivardeklaration (AGI)', kontering: 'Debet 7xxx och 7510, kredit 2710, 2731 och 1930; semesterlöneskuld 2920 och 2940', active: paysSalaries },
    { key: 'anlaggningar', label: 'Anläggningstillgångar', description: 'Anläggningsregister med årliga avskrivningar', kontering: 'Debet 78xx, kredit ackumulerade avskrivningar (t.ex. 1219, 1229)', active: true },
    { key: 'periodiseringar', label: 'Periodiseringar', description: 'Periodiseringsscheman vars delposter bokförs på förfallodagen', kontering: 'Debet/kredit 17xx respektive 29xx', active: true },
    { key: 'stripe', label: 'Kortbetalningar (Stripe)', description: 'Stripe-saldot som eget konto: betalningar, återbetalningar, utbetalningar och Stripes avgifter hämtas dagligen till transaktionsinkorgen och bokförs när användaren godkänner dem. Avgiftsraderna bokförs antingen var för sig eller kopplas till en samlad verifikation för Stripes månadsfaktura, aldrig båda; betallänkar på kundfakturor', kontering: `Betalning: debet ${facts.stripeBalanceLedger}, kredit 30xx och 26xx, eller 1510 mot kundfaktura. Avgifter: debet 6570 för kortavgift, övriga Stripe-tjänster med omvänd skattskyldighet (2645/2614), kredit ${facts.stripeBalanceLedger}. Utbetalning: debet 1930, kredit ${facts.stripeBalanceLedger}`, active: c.stripe },
    { key: 'webbutik', label: 'Webbutiker (Shopify, WooCommerce, Nyehandel, Zettle)', description: 'Order och återbetalningar hämtas som underlag och bokförs när användaren godkänner dem', kontering: 'Vid bokföring av ordern', active: c.shopify || c.woocommerce || c.nyehandel || c.zettle },
    { key: 'moms', label: 'Momsredovisning', description: 'Momsdeklaration per period från bokförda belopp, redovisning av momsskulden', kontering: 'Debet 26xx, kredit 2650 (eller omvänt)', active: s?.vat_registered === true },
    { key: 'dimensioner', label: 'Dimensioner', description: facts.dimensions.length ? `Konteringsrader märks med ${facts.dimensions.map((d) => d.name).join(', ')}; påverkar inte huvudbokföringens saldon` : 'Kostnadsställen och projekt på konteringsrader; påverkar inte huvudbokföringens saldon', kontering: 'Ingen egen kontering', active: s?.dimensions_enabled === true },
  ]

  const switched = facts.switchedRules ?? NO_SWITCHED_RULES
  // The source types only a switched rule writes: listed while it can write
  // them or once it has.
  const switchedSourceTypes: Partial<Record<JournalEntrySourceType, boolean>> = {
    collection_settlement: switched.switches.collections || switched.vouchers.collectionSettlement,
    customer_loss: switched.switches.customerLoss || switched.vouchers.customerLoss,
    counterparty_setoff: Boolean(switched.switches.counterpartySetoff || switched.vouchers.counterpartySetoff),
  }
  const sourceTypes = (Object.keys(STANDARD_VOUCHER_SERIES_MAP) as JournalEntrySourceType[]).filter(
    (sourceType) => switchedSourceTypes[sourceType] !== false,
  )
  const perSourceType = sourceTypes.map((source_type) => {
    const series = resolveDefaultSeriesForSource((s?.default_voucher_series_per_source_type ?? null) as VoucherSeriesMap | null, source_type)
    return { source_type, label: SOURCE_TYPE_LABELS_SV[source_type], series, series_label: seriesLabel(series, labels) }
  })

  const cashOverrides = facts.cashAccounts
    .filter((a) => a.enabled)
    .flatMap((a) => {
      const series = cashAccountSeriesOverride(a)
      return series ? [{ account_name: a.name ?? a.ledger_account, ledger_account: a.ledger_account, series, series_label: seriesLabel(series, labels) }] : []
    })

  // BFNAR 2013:2 p. 9.2-9.15: every series in use is described, the
  // receipts series with what goes there.
  const receipts = facts.receiptSeries
    ? { series: facts.receiptSeries, series_label: seriesLabel(facts.receiptSeries, labels) }
    : null
  // Every series a store names for a payment method, stores and methods in a
  // fixed order: a configured series is documented before it is used.
  const webshopOverrides = [...(facts.webshopStores ?? [])]
    .sort((a, b) => a.store_scope.localeCompare(b.store_scope) || a.platform.localeCompare(b.platform))
    .flatMap((store) =>
      Object.entries(store.payment_method_account_map ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([method, policy]) =>
          // The series a booked method names (resolvePaymentAccount reads it the same way).
          policy?.mode === 'book' && isVoucherSeriesLetter(policy.voucher_series)
            ? [{ store: store.store_scope, payment_method: method, series: policy.voucher_series, series_label: seriesLabel(policy.voucher_series, labels) }]
            : [],
        ),
    )

  const sequences = [...facts.sequences]
    .sort((a, b) => a.voucher_series.localeCompare(b.voucher_series))
    .map((v) => ({ series: v.voucher_series, series_label: seriesLabel(v.voucher_series, labels), last_number: v.last_number }))

  const oreDefault = s?.ore_rounding === true
  const behandlingsregler: SystemdokumentationRule[] = [
    { rubrik: 'Verifikationsnummer', text: 'Tilldelas i löpande följd av databasfunktionen commit_journal_entry vid bokföring, unikt per företag, räkenskapsår och serie, säkert vid samtidiga anrop. Kan inte sättas manuellt. Luckor förklaras i systemets funktion för nummerluckor och förklaringarna bevaras.' },
    { rubrik: 'Balanskontroll', text: 'Varje verifikation måste balansera (debet lika med kredit, båda större än noll); databasen avvisar allt annat.' },
    { rubrik: 'Fakturanummer, serie', text: `${INVOICE_NUMBER_RULES.serie} ${INVOICE_NUMBER_RULES.nasta_nummer}` },
    { rubrik: 'Fakturanummer, unika och i ordning', text: `${INVOICE_NUMBER_RULES.unikt} ${INVOICE_NUMBER_RULES.ordning}` },
    { rubrik: 'Fakturanummer, införande', text: INVOICE_NUMBER_RULES.andring },
    { rubrik: 'Öresavrundning på kundfakturor', text: `${oreDefault ? 'Företagsinställningen avrundar fakturabeloppet till hel krona; skillnaden bokförs på 3740 utan moms.' : 'Företagsinställningen är avstängd: kundfakturor avrundas inte till hel krona.'} ${ROUNDED_INVOICE_TOTAL_RULE}` },
    { rubrik: 'Öresavrundning på fakturor från andra system', text: EXTERNAL_INVOICE_TOTAL_RULE },
    { rubrik: 'Öresavrundning på leverantörsfakturor', text: SUPPLIER_INVOICE_ROUNDING_RULES.val },
    { rubrik: 'Öresavrundning, registrering', text: SUPPLIER_INVOICE_ROUNDING_RULES.registrering },
    { rubrik: 'Öresavrundning och moms', text: `${SUPPLIER_INVOICE_ROUNDING_RULES.moms} ${SUPPLIER_INVOICE_ROUNDING_RULES.omfattning}` },
    { rubrik: 'Öresavrundning, kontantmetoden', text: SUPPLIER_INVOICE_ROUNDING_RULES.betalning_kontantmetoden },
    { rubrik: 'Öresavrundning, införande', text: SUPPLIER_INVOICE_ROUNDING_RULES.historik },
    { rubrik: 'Bokslut enligt kontantmetoden', text: KONTANTMETOD_CUTOFF_RULES },
    { rubrik: 'Leverantörsbetalningens belopp', text: `${SUPPLIER_PAYMENT_RULES.bankmatchning} ${SUPPLIER_PAYMENT_RULES.andring} ${SUPPLIER_PAYMENT_RULES.historik}` },
    { rubrik: 'Moms', text: 'Momssats väljs per rad och byts inte automatiskt efter datum. Utgående moms bokförs på 2611, 2621 och 2631 efter sats, ingående på 2641. Omvänd skattskyldighet vid inköp bokför beräknad utgående moms på 2614, 2624 eller 2634 och ingående på 2645 (utland) eller 2647 (inrikes). Förvärv av varor från ett annat EU-land bokförs från leverantörsfakturan med omvänd skattskyldighet och beskattningsunderlaget i ruta 20. Importmoms skapas inte automatiskt från leverantörsfakturor utan bokförs manuellt.' },
    { rubrik: 'Bankavstämning', text: 'Banktransaktioner matchas mot bokförda verifikationer på belopp och datum, referens, datumintervall och sannolikhet. Förslag med mycket hög säkerhet kopplas automatiskt mot redan bokförda verifikationer; inga nya verifikationer skapas då.' },
    { rubrik: 'Skattekontoavstämning', text: 'Händelser på skattekontot matchas mot bokförda verifikationer på belopp och datum. En händelse kopplas automatiskt till en redan bokförd verifikation när beloppet är exakt detsamma, datumen ligger högst tre dagar isär och ingen annan händelse eller verifikation med samma belopp ligger nära i tiden; inga nya verifikationer skapas då. Övriga matchningar är förslag som en användare godkänner. Ingående balanser kopplas aldrig automatiskt, och en koppling som en användare har tagit bort görs inte om automatiskt. Regeln infördes med migration 20261217091137; programversion och driftsättning framgår av behandlingshistoriken.' },
    { rubrik: 'Maskinell och automatisk bokföring', text: 'Förslag från maskinella hjälpmedel (kategorisering av banktransaktioner, avläsning av underlag) bokförs först när en användare har godkänt dem. Utan godkännande per verifikation bokför: schemalagda periodiseringsposter, återkommande fakturor med automatiskt utskick och API-nycklar med skrivbehörighet. Varje verifikation registreras i behandlingshistoriken med tidpunkt, sätt och utförare.' },
    { rubrik: 'Valutor', text: 'Belopp i utländsk valuta räknas om med Riksbankens kurs; valutaomvärdering bokförs som egen verifikation.' },
    { rubrik: 'SIE-import', text: SIE_IMPORT_RULES },
    { rubrik: 'Varor från annat EU-land, registreringsdatum', text: EU_GOODS_REGISTRATION_DATE_RULE },
  ]
  const collections = facts.collections ?? null
  if (collections) behandlingsregler.push({ rubrik: 'Påminnelser och inkasso', text: collectionsRuleText(collections) })
  if (s?.accounting_method === 'cash') {
    behandlingsregler.push({ rubrik: 'Varor från annat EU-land, kontantmetoden', text: KONTANTMETOD_EU_GOODS_RULE })
  }
  if ((switched.switches.cashPartialPayments && s?.accounting_method === 'cash') || switched.vouchers.cashPartialPayments) {
    behandlingsregler.push({ rubrik: 'Delbetalningar, kontantmetoden', text: CASH_PARTIAL_PAYMENT_RULE })
  }
  if (switched.switches.counterpartySetoff || switched.vouchers.counterpartySetoff) {
    behandlingsregler.push({ rubrik: 'Kvittning', text: COUNTERPARTY_SETOFF_RULE })
  }
  if (paysSalaries) {
    behandlingsregler.push({
      rubrik: 'Semesterlöneskuld',
      // Read in place: the ledger kernel does not import payroll (lib/modules
      // boundary); anything but the non-default value is the default.
      text: vacationLiabilityRuleText(
        s?.salary_vacation_liability_method === 'remeasure' ? 'remeasure' : 'accrual',
        (s?.salary_calculation_policy as { vacation_day_value?: unknown } | null | undefined)?.vacation_day_value === 'percent_4_6'
          ? 'percent_4_6'
          : 'daily_divisor',
      ),
    })
  }
  if (s?.auto_lock_period_days != null) {
    behandlingsregler.push({ rubrik: 'Automatisk låsning', text: `Låsdatumet flyttas fram automatiskt ${s.auto_lock_period_days} dagar efter varje kalendermånads slut.` })
  }

  const integrationer: SystemdokumentationIntegration[] = [
    { key: 'enable_banking', label: 'Enable Banking (PSD2)', description: 'Bankkontosynkronisering: bank till systemet, läsning av transaktioner och saldon', active: c.bank },
    { key: 'skatteverket', label: 'Skatteverket', description: 'Momsdeklaration, arbetsgivardeklaration (AGI) och skattekonto; inlämning signeras med BankID', active: c.skatteverket },
    { key: 'peppol', label: 'Peppol (accesspunkt Qvalia)', description: 'E-fakturor in och ut', active: c.peppol },
    { key: 'stripe', label: 'Stripe', description: 'Betallänkar på kundfakturor, betalningar och utbetalningar', active: c.stripe },
    { key: 'shopify', label: 'Shopify', description: 'Order och återbetalningar som underlag', active: c.shopify },
    { key: 'woocommerce', label: 'WooCommerce', description: 'Order och återbetalningar som underlag', active: c.woocommerce },
    { key: 'nyehandel', label: 'Nyehandel', description: 'Order och återbetalningar som underlag', active: c.nyehandel },
    { key: 'zettle', label: 'Zettle', description: 'Order och återbetalningar som underlag', active: c.zettle },
    { key: 'whatsapp', label: 'WhatsApp (Meta)', description: 'Kvitton och underlag som skickas via WhatsApp', active: c.whatsapp },
    { key: 'email_inbox', label: 'E-postinkorg', description: 'Underlag hämtade från företagets e-post', active: c.email_inbox },
    { key: 'cloud_backup', label: 'Molnsynkronisering (Google Drive, Dropbox)', description: 'Kopia av Komplett arkiv i företagets egen molnlagring', active: c.cloud_backup },
    { key: 'ai', label: 'Maskinell behandling (Amazon Bedrock, EU)', description: 'Kategorisering av transaktioner och avläsning av underlag med Anthropics Claude-modeller inom EU; förslag, aldrig bokföring utan godkännande', active: facts.env.hosted },
    { key: 'resend', label: 'Resend', description: 'E-post ut (fakturor, påminnelser) och in (dokumentinkorgens adress)', active: facts.env.hosted },
    { key: 'riksbanken', label: 'Riksbanken', description: 'Valutakurser', active: true },
  ]
  if (collections) {
    integrationer.push({
      key: 'collections',
      label: `Påminnelser och inkasso (${collections.display_name}, via Accounted Connect)`,
      description:
        'Fakturor som en användare väljer att lämna över skickas till inkassobolaget, som sköter påminnelser och inkassokrav; ärendenas status hämtas tillbaka. Inga uppgifter om företaget lämnade appen förrän en administratör hade godkänt inkassobolagets villkor.',
      active: collections.state === 'active',
    })
  }

  const apiKeys: SystemdokumentationApiKey[] = facts.apiKeys
    .map((k) => ({
      name: k.name,
      key_prefix: k.key_prefix,
      owner_label: label(k.user_id),
      scopes: (k.scopes ?? []).map(scopeLabel),
      created_at: k.created_at,
      last_used_at: k.last_used_at,
      unattended_commit_limit: toNumber(k.unattended_commit_limit),
    }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))

  const roleOrder: Record<CompanyRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3, invoicer: 4, attester: 5 }
  const members = [...facts.members]
    .sort((a, b) => roleOrder[a.role] - roleOrder[b.role] || a.joined_at.localeCompare(b.joined_at))
    .map((m) => ({ role: m.role, label: label(m.user_id), joined_at: m.joined_at }))

  return {
    generated_at: facts.env.generatedAt,
    app_version: facts.env.appVersion,
    system: { name: facts.env.appName, url: facts.env.appUrl, hosted: facts.env.hosted },
    company: {
      name: facts.company.name,
      org_number: facts.company.org_number,
      entity_type: s?.entity_type ?? null,
      accounting_method: s?.accounting_method ?? null,
      accounting_framework: facts.company.accounting_framework ?? null,
      moms_period: s?.moms_period ?? null,
      vat_registered: s?.vat_registered === true,
      pays_salaries: paysSalaries,
      fiscal_year_start_month: s?.fiscal_year_start_month ?? null,
    },
    period: {
      id: facts.period.id,
      name: facts.period.name,
      start: facts.period.period_start,
      end: facts.period.period_end,
      is_closed: facts.period.is_closed,
      locked_at: facts.period.locked_at,
    },
    kontoplan: {
      standard: 'BAS 2026',
      accounts: facts.accounts,
      class_summary: [...classCounts.entries()].sort((a, b) => a[0] - b[0]).map(([account_class, count]) => ({ account_class, count })),
      sie_import_regler: SIE_IMPORT_RULES,
    },
    delsystem,
    verifikationsserier: {
      per_source_type: perSourceType,
      cash_account_overrides: cashOverrides,
      receipts,
      webshop_overrides: webshopOverrides,
      sequences,
      ordning: [...VOUCHER_SERIES_RULES.ordning],
      undantag: [...VOUCHER_SERIES_RULES.undantag],
    },
    behandlingsregler,
    rattelse_och_las: {
      lock_date: s?.bookkeeping_locked_through ?? null,
      auto_lock_period_days: s?.auto_lock_period_days ?? null,
      rules: [...CORRECTION_AND_LOCK_RULES],
    },
    behorigheter: { mfa_required: facts.env.mfaRequired, members, api_keys: apiKeys },
    integrationer,
    arkivering: {
      lagringsregel: ARCHIVE_RULES.lagringsregel,
      format: ARCHIVE_RULES.format,
      integritetskontroll: ARCHIVE_RULES.integritetskontroll,
      lagringsplats: ARCHIVE_RULES.lagringsplats,
      behandlingshistorik: `${BEHANDLINGSHISTORIK_RULES.beskrivning} ${BEHANDLINGSHISTORIK_RULES.rapport}.`,
    },
  }
}

function kronor(value: number | string): string {
  return `${Number(value).toLocaleString('sv-SE', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} kr`
}

/** The rules a live collections connection applies, as stored on it. */
export function collectionsRuleText(c: SystemdokumentationCollections): string {
  const parts = [
    `Fakturor lämnas till inkassobolaget först när en användare väljer det för fakturan, från ${kronor(c.minimum_amount)}; första steget är ${c.default_start_step === 'collection' ? 'inkassokrav' : 'påminnelse'}.`,
    'Inkassobolaget frågar alltid innan ett inkassokrav skickas och innan ett ärende går till Kronofogden.',
    'Innan en faktura lämnas över, och innan inkassobolaget får gå vidare till nästa steg, kontrolleras att fakturan fortfarande är obetald enligt bokföringen och att banken inte visar en obokförd inbetalning som kan vara den.',
    'Betalningar och kreditfakturor som bokförs på en faktura hos inkassobolaget rapporteras automatiskt till inkassobolaget, och en borttagen betalning återkallas där. Varje ny inbetalning i banken som kan vara betalning av en sådan faktura pausar ärendet hos inkassobolaget tills en användare har tagit ställning, och en gång per dygn jämförs det belopp inkassobolaget kräver med bokföringen.',
    'Bara en person godkänner en överlämning eller nästa steg i Accounted; en AI-agent eller API-nyckel kan föreslå dem men inte godkänna dem.',
    'Medan kopplingen är aktiv skickar Accounted inga egna påminnelser och bokför inga egna påminnelseavgifter; inkassobolaget sköter påminnelserna.',
    'Fakturans status och bokföring ändras inte av överlämningen. Ärendets förlopp och varje beslut om det sparas i en logg som inte kan ändras.',
    c.reminder_fee_terms_since
      ? `Påminnelseavgift begärs bara för fakturor utfärdade från och med ${c.reminder_fee_terms_since}, då företagets villkor anger den.`
      : 'Ingen påminnelseavgift begärs: företaget har inte angett att den är avtalad.',
    c.late_interest_percent !== null && c.late_interest_agreed_since
      ? `Avtalad dröjsmålsränta ${Number(c.late_interest_percent).toLocaleString('sv-SE')} procent för företagskunder på fakturor från och med ${c.late_interest_agreed_since}; annars räntelagens ränta.`
      : 'Dröjsmålsränta enligt räntelagen.',
    `Inbetalningar som inkassobolaget tar emot bokförs på konto ${c.clearing_account} och utbetalningar från inkassobolaget på konto ${c.payout_account}, ${c.auto_book_collected_payments || c.auto_book_settlements ? 'delvis automatiskt' : 'efter att en användare har godkänt varje bokföring'}.`,
    'Varje inbetalning som inkassobolaget tagit emot får ett betalningsunderlag som Accounted upprättar ur inkassobolagets uppgifter (faktura, ärende, belopp, betalningsdag, inkassobolagets referens och när och av vem den bokfördes); underlaget arkiveras innan verifikationen bokförs, och avräkningen från inkassobolaget bifogas samma verifikation som kopia när utbetalningen bokförs.',
    'En inbetalning som inkassobolaget tagit emot kan inte makuleras med en vanlig storno, eftersom fakturan då skulle stå som betald mot en öppen fordran. Den rättas genom att bokföras om under Avräkningar: verifikationen stornas, betalningen tas bort från fakturan och bokförs på nytt med ett nytt betalningsunderlag som anger vilken verifikation det ersätter, och den stornerade verifikationen sparas med sitt underlag. Makuleras en utbetalning från inkassobolaget går den tillbaka till en användare för att bokföras på nytt.',
    `En inbetalning som inkassobolaget tagit emot på en faktura som är bokförd som konstaterad kundförlust bokförs i stället som återvunnen kundförlust (konto 3950 och den utgående momsen redovisas på nytt) mot konto ${c.clearing_account}, alltid efter att en användare har godkänt den, med betalningsunderlaget som underlag; fakturan förblir en kundförlust, och bokföringen rättas på samma sätt under Avräkningar.`,
    'Bankraden för en bokförd utbetalning kopplas till utbetalningens verifikation när den hittas (samma belopp, inom tre dagar, på det bankkonto utbetalningen bokförs mot, inkassobolagets referens i texten), och radens förslag om betalning av en öppen faktura tas bort.',
    'En utbetalning som verkar redan bokförd för hand bokförs inte förrän en användare har bekräftat att den inte är en dubblett, eller markerat den som hanterad på annat sätt med en motivering; båda besluten loggas med användaren.',
    'Ändringar av reglerna registreras i behandlingshistoriken.',
  ]
  return parts.join(' ')
}

type Rows<T> = { data: T[] | null; error: { message: string } | null }

/** A side table that fails is reported as empty, with a warning: never a reason to refuse the document. */
async function optional<T>(companyId: string, what: string, query: PromiseLike<Rows<T>>): Promise<T[]> {
  try {
    const { data, error } = await query
    if (error) {
      log.warn('systemdokumentation optional read failed', { companyId, what, error: error.message })
      return []
    }
    return data ?? []
  } catch (err) {
    log.warn('systemdokumentation optional read threw', { companyId, what, error: String(err) })
    return []
  }
}

/** A read the document cannot do without: members, series, bank accounts. An empty section would be a wrong document, not a degraded one. */
async function required<T>(what: string, query: PromiseLike<Rows<T>>): Promise<T[]> {
  const { data, error } = await query
  if (error) throw new Error(`Kunde inte hämta ${what}: ${error.message}`, { cause: dbError(error, null) })
  return data ?? []
}

/** Reads the company's configuration; null when the räkenskapsår is not the company's. */
export async function loadSystemdokumentationFacts(
  supabase: SupabaseClient,
  companyId: string,
  periodId: string,
  options: SystemdokumentationOptions = {},
): Promise<SystemdokumentationFacts | null> {
  const [{ data: periodData, error: periodError }, { data: companyData }, { data: settingsData }] = await Promise.all([
    supabase.from('fiscal_periods').select('id, name, period_start, period_end, is_closed, locked_at').eq('id', periodId).eq('company_id', companyId).maybeSingle(),
    supabase.from('companies').select('name, org_number, accounting_framework').eq('id', companyId).maybeSingle(),
    supabase
      .from('company_settings')
      .select(
        'entity_type, accounting_method, moms_period, vat_registered, pays_salaries, fiscal_year_start_month, bookkeeping_locked_through, auto_lock_period_days, default_voucher_series, default_voucher_series_per_source_type, voucher_series_labels, ore_rounding, dimensions_enabled, recurring_invoices_enabled, invoice_payment_links_enabled, salary_vacation_liability_method, salary_calculation_policy',
      )
      .eq('company_id', companyId)
      .maybeSingle(),
  ])
  if (periodError) throw new Error(`Kunde inte hämta räkenskapsår: ${periodError.message}`, { cause: dbError(periodError, null) })
  const period = periodData as SystemdokumentationPeriodRow | null
  if (!period) return null

  const [accounts, sequences, cashAccounts, members, dimensions, stripe, peppol, skatteverket, shopify, woocommerce, nyehandel, zettle, mail, cloudBackup, whatsappDefault, whatsappLast] = await Promise.all([
    fetchAllRows<SystemdokumentationAccount>(({ from, to }) =>
      supabase.from('chart_of_accounts').select('account_number, account_name, account_class, sru_code').eq('company_id', companyId).eq('is_active', true).order('account_number').range(from, to),
    ),
    required<{ voucher_series: string; last_number: number }>('verifikationsserier', supabase.from('voucher_sequences').select('voucher_series, last_number').eq('company_id', companyId).eq('fiscal_period_id', periodId)),
    required<SystemdokumentationFacts['cashAccounts'][number]>('bankkonton', supabase.from('cash_accounts').select('name, ledger_account, voucher_series, source, enabled').eq('company_id', companyId)),
    required<{ user_id: string; role: CompanyRole; joined_at: string }>('medlemmar', supabase.from('company_members').select('user_id, role, joined_at').eq('company_id', companyId)),
    optional<{ name: string }>(companyId, 'dimensions', supabase.from('dimensions').select('name').eq('company_id', companyId).eq('is_active', true).order('sie_dim_no')),
    optional<{ id: string; stripe_account_id?: string | null }>(companyId, 'stripe_connections', supabase.from('stripe_connections').select('id, stripe_account_id').eq('company_id', companyId).eq('status', 'active').order('connected_at', { ascending: true }).limit(1)),
    optional<{ id: string }>(companyId, 'peppol_registrations', supabase.from('peppol_registrations').select('id').eq('company_id', companyId).is('deregistered_at', null).limit(1)),
    optional<{ id: string }>(companyId, 'skatteverket_company_connections', supabase.from('skatteverket_company_connections').select('id').eq('company_id', companyId).in('status', ['partial', 'verified']).limit(1)),
    optional<{ id: string }>(companyId, 'shopify_connections', supabase.from('shopify_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1)),
    optional<{ id: string }>(companyId, 'woocommerce_connections', supabase.from('woocommerce_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1)),
    optional<{ id: string }>(companyId, 'nyehandel_connections', supabase.from('nyehandel_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1)),
    optional<{ id: string }>(companyId, 'zettle_connections', supabase.from('zettle_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1)),
    optional<{ id: string }>(companyId, 'mail_connections', supabase.from('mail_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1)),
    optional<{ id: string }>(companyId, 'extension_data', supabase.from('extension_data').select('id').eq('company_id', companyId).eq('extension_id', 'cloud-backup').limit(1)),
    optional<{ id: string }>(companyId, 'whatsapp_phone_links', supabase.from('whatsapp_phone_links').select('id').eq('default_company_id', companyId).is('revoked_at', null).limit(1)),
    optional<{ id: string }>(companyId, 'whatsapp_phone_links', supabase.from('whatsapp_phone_links').select('id').eq('last_company_id', companyId).is('revoked_at', null).limit(1)),
  ])

  // Where the Stripe balance books: a behandlingsregel the document states,
  // so it follows the company's choice of account. Read like the bank accounts:
  // the company's first Stripe account's, else the balance that names none.
  const stripeBalanceLedger =
    (await providerBalanceLedger(supabase, companyId, 'stripe', stripe[0]?.stripe_account_id ?? null))
    ?? (await providerBalanceLedger(supabase, companyId, 'stripe'))
    ?? ''
  // The receipts series, read on its own so a database without the column
  // yet still documents everything else.
  const receiptSeries = await readReceiptVoucherSeries(supabase, companyId)
  // The stores' payment-method settings: a series a store names is a
  // configured series, so a failed read fails the document.
  const webshopStores = await required<Pick<WebshopStoreSettings, 'platform' | 'store_scope' | 'payment_method_account_map'>>(
    'webbutiker',
    supabase.from('webshop_store_settings').select('platform, store_scope, payment_method_account_map').eq('company_id', companyId),
  )

  // The live collections connection, if any. A failed read is reported and
  // left out, like the other side tables.
  const collectionsRows = await optional<SystemdokumentationCollections>(
    companyId,
    'collection_connections',
    supabase
      .from('collection_connections')
      .select('display_name, state, minimum_amount, default_start_step, reminder_fee_terms_since, late_interest_percent, late_interest_agreed_since, clearing_account, payout_account, auto_book_collected_payments, auto_book_settlements')
      .eq('company_id', companyId)
      .neq('state', 'disconnected')
      .limit(1),
  )

  // Vouchers only a switched rule writes (drafts are no vouchers). Required:
  // leaving a used series out would be a wrong document, not a degraded one.
  const [settlementVouchers, customerLossVouchers, cashPartialVouchers, setoffVouchers, pooledInstallments] = await Promise.all([
    required<{ id: string }>('verifikationer', supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('source_type', 'collection_settlement').neq('status', 'draft').limit(1)),
    required<{ id: string }>('verifikationer', supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('source_type', 'customer_loss').neq('status', 'draft').limit(1)),
    required<{ id: string }>(
      'verifikationer',
      supabase
        .from('journal_entries')
        .select('id')
        .eq('company_id', companyId)
        .eq('source_type', 'invoice_cash_payment')
        .like('description', `${CASH_PARTIAL_FIRST_DESCRIPTION}%`)
        .neq('status', 'draft')
        .limit(1),
    ),
    required<{ id: string }>('verifikationer', supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('source_type', 'counterparty_setoff').neq('status', 'draft').limit(1)),
    // A part payment in a deposit stands in a samlingsverifikat, whose text
    // does not say so: its payment row does. Optional: a database without the
    // column (20261229155351) has none.
    optional<{ id: string }>(
      companyId,
      'invoice_payments.cash_installment',
      supabase.from('invoice_payments').select('id').eq('company_id', companyId).not('cash_installment', 'is', null).limit(1),
    ),
  ])
  const switchedRules: SystemdokumentationSwitchedRules = {
    switches: {
      cashPartialPayments: cashPartialPaymentsEnabled(),
      collections: readCollectionsEnv().enabled,
      customerLoss: customerLossEnabled(),
      counterpartySetoff: counterpartySetoffEnabled(),
    },
    vouchers: {
      cashPartialPayments: cashPartialVouchers.length > 0 || pooledInstallments.length > 0,
      collectionSettlement: settlementVouchers.length > 0,
      customerLoss: customerLossVouchers.length > 0,
      counterpartySetoff: setoffVouchers.length > 0,
    },
  }

  const memberIds = members.map((m) => m.user_id)
  let apiKeys: SystemdokumentationApiKeyRow[] = []
  if (options.serviceClient && memberIds.length > 0) {
    apiKeys = await optional<SystemdokumentationApiKeyRow>(
      companyId,
      'api_keys',
      options.serviceClient.from('api_keys').select('name, key_prefix, user_id, scopes, created_at, last_used_at, unattended_commit_limit').eq('company_id', companyId).in('user_id', memberIds).is('revoked_at', null),
    )
  }

  let labels = new Map<string, string>()
  if (options.resolveUserLabels && memberIds.length > 0) {
    try {
      labels = await options.resolveUserLabels(memberIds)
    } catch (err) {
      log.warn('user label resolution failed', { companyId, error: String(err) })
    }
  }

  const branding = getBranding()
  const company = (companyData as SystemdokumentationFacts['company'] | null) ?? { name: null, org_number: null, accounting_framework: null }
  return {
    company,
    settings: (settingsData as SystemdokumentationSettingsRow | null) ?? null,
    period,
    accounts,
    sequences,
    cashAccounts,
    receiptSeries: receiptSeries ?? null,
    stripeBalanceLedger,
    webshopStores,
    members,
    apiKeys,
    dimensions,
    connections: {
      bank: cashAccounts.some((a) => a.enabled && a.source === 'enable_banking'),
      skatteverket: skatteverket.length > 0,
      peppol: peppol.length > 0,
      stripe: stripe.length > 0,
      shopify: shopify.length > 0,
      woocommerce: woocommerce.length > 0,
      nyehandel: nyehandel.length > 0,
      zettle: zettle.length > 0,
      whatsapp: whatsappDefault.length > 0 || whatsappLast.length > 0,
      email_inbox: mail.length > 0,
      cloud_backup: cloudBackup.length > 0,
    },
    collections: collectionsRows[0] ?? null,
    switchedRules,
    labels,
    env: {
      appName: branding.appName,
      appUrl: branding.appUrl,
      hosted: !isSelfHosted() && (branding.appUrl.includes(HOSTED_APP_URL_HINT) || flagEnabled(process.env.NEXT_PUBLIC_REQUIRE_MFA)),
      mfaRequired: flagEnabled(process.env.NEXT_PUBLIC_REQUIRE_MFA),
      appVersion: options.appVersion ?? null,
      generatedAt: (options.now ?? new Date()).toISOString(),
    },
  }
}

/** Loads and builds; null when the räkenskapsår is not the company's. */
export async function generateSystemdokumentation(
  supabase: SupabaseClient,
  companyId: string,
  periodId: string,
  options: SystemdokumentationOptions = {},
): Promise<SystemdokumentationReport | null> {
  const facts = await loadSystemdokumentationFacts(supabase, companyId, periodId, options)
  return facts ? buildSystemdokumentation(facts) : null
}
