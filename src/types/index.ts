// Entity types (legal forms). Every form-dependent fact lives in one profile
// per form under lib/company/forms/ (docs/LEGAL-FORMS.md); call sites read a
// capability through lib/company/entity-type.ts and never compare the form to
// a string. Adding a member here fails compilation until the profile exists.
export type EntityType =
  | 'enskild_firma'
  | 'aktiebolag'
  | 'ideell_forening'
  | 'ekonomisk_forening'
  | 'bostadsrattsforening'

// Swedish accounting framework. K2 (BFNAR 2016:10) is the default simplified
// ruleset for smaller AB; K3 (BFNAR 2012:1) is the principles-based ruleset
// required for medium-to-large AB and permitted voluntarily for smaller ones.
// Only meaningful for legal forms that prepare an annual report. Eligibility
// for a specific framework is resolved through lib/company/entity-type.ts.
export type AccountingFramework = 'k2' | 'k3'

// The country whose law a company's books follow (ISO 3166-1 alpha-2) and the
// currency its ledger is kept in (ISO 4217). Pinned by CHECKs on companies
// (migration 20261016006000) to the one country and currency the product
// supports; a country pack widens the CHECK and these types together.
export type CompanyJurisdiction = 'SE'
export type LedgerCurrency = 'SEK'

// Company role for multi-tenant access. 'invoicer' (shown as Fakturering)
// reaches only customers, invoices, quotes, orders and articles
// (lib/auth/invoicer).
export type CompanyRole = 'owner' | 'admin' | 'member' | 'viewer' | 'invoicer'

// Team (consulting firm grouping). 'personal' teams are the implicit
// one-per-user grouping; 'byra' teams are ops-created accounting-firm
// tenants (WL-08) with invites, a brand, and cockpit access.
export interface Team {
  id: string
  name: string
  kind: 'personal' | 'byra'
  created_by: string
  created_at: string
  updated_at: string
}

// Company (multi-tenant identity)
export interface Company {
  id: string
  name: string
  org_number: string | null
  entity_type: EntityType
  accounting_framework: AccountingFramework
  jurisdiction: CompanyJurisdiction
  ledger_currency: LedgerCurrency
  created_by: string
  team_id: string | null
  archived_at: string | null
  created_at: string
  updated_at: string
  // Denormalised from company_settings onto the active company in the
  // dashboard layout so context consumers (e.g. the settings rail) can tell
  // whether the company is a registered employer without an extra fetch.
  // Optional because it isn't a column on `companies`. #782
  pays_salaries?: boolean
}

export const COMPANY_MIGRATION_RESET_COUNT_KEYS = [
  'journal_entries',
  'committed_import_entries',
  'transactions',
  'fiscal_periods',
  'documents',
  'voucher_sequences',
  'sie_imports',
  'bank_file_imports',
  'skattekonto_file_imports',
  'customers',
  'suppliers',
  'invoices',
  'supplier_invoices',
  'bank_connections',
] as const

export type CompanyMigrationResetCountKey =
  (typeof COMPANY_MIGRATION_RESET_COUNT_KEYS)[number]

export type CompanyMigrationResetBlockerCode =
  | 'company_not_found'
  | 'company_already_archived'
  | 'migration_window_expired'
  | 'sandbox_company'
  | 'locked_or_closed_periods'
  | 'authority_submission_detected'
  | 'live_bank_connections'
  | 'imports_in_progress'
  | 'active_integrations_or_schedules'
  | 'background_work_in_progress'

export interface CompanyMigrationResetBlocker {
  code: CompanyMigrationResetBlockerCode
  count: number
}

export interface CompanyMigrationResetEligibility {
  eligible: boolean
  display_name: string
  created_at: string
  window_ends_at: string
  counts: Record<CompanyMigrationResetCountKey, number>
  blockers: CompanyMigrationResetBlocker[]
}

export interface CompanyMigrationResetRpcResult {
  ok: boolean
  code?: string
  details?: unknown
  eligibility?: CompanyMigrationResetEligibility
  reset_id?: string
  source_company_id?: string
  replacement_company_id?: string
  archived_at?: string
  counts?: CompanyMigrationResetEligibility['counts']
}

// Fiscal-year reset (issue #1883): guarded hard-delete of one OPEN fiscal
// year's vouchers. Mirrors the migration-reset envelope shapes above.
export type FiscalYearResetBlockerCode =
  | 'period_closed'
  | 'period_locked'
  | 'company_lock_date'
  | 'year_end_state'
  | 'arsredovisning_state'
  | 'next_year_dependency'
  | 'vat_declared'
  | 'agi_declared'
  | 'rot_rut_state'
  | 'cross_year_reference'
  | 'retained_import_history'
  | 'unfinished_import'
  | 'sie_import_in_place'

export interface FiscalYearResetBlocker {
  code: FiscalYearResetBlockerCode
  count?: number
  date?: string
}

export interface FiscalYearResetEligibility {
  eligible: boolean
  blockers: FiscalYearResetBlocker[]
  period: {
    id: string
    name: string
    period_start: string
    period_end: string
  }
  counts: {
    vouchers: number
    documents_to_detach: number
  }
  // The following räkenskapsår, when one exists. Its own opening balances
  // are never touched by the reset and are disclosed, not treated as a
  // dependency (migration 20260904163000).
  next_period: {
    id: string
    name: string
    has_opening_balances: boolean
  } | null
}

/** What the reset dialog reads: the eligibility, and what the reset does to the company's utlägg. */
export interface FiscalYearResetPreview extends FiscalYearResetEligibility {
  /** Utlägg whose own verifikat the reset deletes. */
  expense_claims: number
  /** Utlägg whose payout the reset deletes: they are unpaid again, though the money is sent. */
  paid_out_claims: number
}

export interface FiscalYearResetRpcResult {
  ok: boolean
  code?: string
  eligible?: boolean
  blockers?: FiscalYearResetBlocker[]
  period?: FiscalYearResetEligibility['period']
  counts?: FiscalYearResetEligibility['counts']
  next_period?: FiscalYearResetEligibility['next_period']
  deleted?: number
  detached_documents?: number
  period_name?: string
}

// Owner reopen of a year closed with a bokslut in Accounted (crm#1290;
// migration 20261018120000, lib/core/bookkeeping/fiscal-year-reopen.ts).
// form_not_supported is the app's own gate (a form without an årsredovisning);
// every other code comes from fiscal_year_reopen_snapshot.
export type FiscalYearReopenBlockerCode =
  | 'not_closed_with_bokslut'
  | 'closed_externally'
  | 'annual_report_submitted'
  | 'annual_report_signed'
  | 'later_year_closed'
  | 'next_year_locked'
  | 'company_lock_date'
  | 'registry_unavailable'
  | 'annual_report_registered'
  | 'form_not_supported'

export interface FiscalYearReopenBlocker {
  code: FiscalYearReopenBlockerCode
  /** company_lock_date: the lock date. */
  date?: string
  /** next_year_locked: the next year's name. */
  name?: string
}

/** A verifikat the reopen reverses by storno, in the order it does so. */
export interface FiscalYearReopenEntry {
  id: string
  kind: 'result_appropriation' | 'opening_balance' | 'closing_entry' | 'currency_revaluation'
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  fiscal_period_id: string
}

export interface FiscalYearReopenEligibility {
  eligible: boolean
  blockers: FiscalYearReopenBlocker[]
  /** A reopen that stopped midway: the year is open, its bokslut not yet reversed. */
  resume: boolean
  period: {
    id: string
    name: string
    period_start: string
    period_end: string
    closing_entry_id: string | null
  }
  next_period: { id: string; name: string } | null
  entries: FiscalYearReopenEntry[]
  annual_report: {
    versions_to_supersede: number
    pending_signatures: number
    agm_date: string | null
  }
  registry: { fetched_at: string | null; reports: number | null }
}

export interface FiscalYearReopenRpcResult extends Partial<FiscalYearReopenEligibility> {
  ok: boolean
  code?: string
  period_name?: string
  resumed?: boolean
  closing_entry_id?: string | null
  next_period_id?: string | null
  superseded_version_ids?: string[]
  voided_signature_request_ids?: string[]
}

// Shape of user_preferences.ui_state. All fields optional: the bag grows
// as UI surfaces add preferences (UI migration plan PR 2/3). Stored bags may
// still carry retired keys (shell, nav_collapsed, nav_folds) from the old
// Standard layout; nothing reads them.
export interface UserUiState {
  // Split-button last-used create modes, keyed per surface (plan PR 3/4),
  // e.g. create_mode.bookkeeping = 'mall'.
  create_mode?: Record<string, string>
  // Assistant panel geometry (components/agent/AgentSheet): docked width,
  // undocked floating rect, and which of the two modes is active. Client
  // re-clamps to the current viewport on read, so stale sizes from another
  // screen are safe.
  agent_panel?: AgentPanelState
  // One-time expired-trial dialog acknowledgement, keyed per company
  // (companyId -> ISO timestamp of the ack). Lives on the user so each
  // member of a company sees the notice once.
  trial_expired_ack?: Record<string, string>
  // Transaktioner column visibility (lib/transactions/columns-v2).
  tx_columns?: { hidden?: string[] }
  // Leverantörsfakturor's extra columns switched on (lib/supplier-invoices/list-columns).
  si_columns?: { shown?: string[] }
  // Kundfakturor's extra columns switched on: 'invoice_date' (app/(dashboard)/invoices/page).
  ci_columns?: { shown?: string[] }
  // Kom igång steps this user chose to skip, keyed per company
  // (companyId -> step ids, lib/onboarding/checklist SKIPPABLE_SETUP_STEPS).
  setup_skipped?: Record<string, string[]>
  // Where this user left the move of the books from another system, keyed
  // per company (companyId -> the act's login or SIE step and the old
  // system, lib/onboarding-books/move-stop). Null in a patch clears it.
  books_move?: Record<string, { step: 'provider' | 'sie'; provider: string | null; bank_first?: true } | null>
  // Hem's first-thing block closed by this user, keyed per company
  // (companyId -> ISO timestamp of the close, lib/onboarding/first-thing).
  first_thing_closed?: Record<string, string>
  // When this user last went through Hem's question walk, keyed per company
  // (companyId -> ISO timestamp); only questions filed later are walked again.
  hem_questions_passed?: Record<string, string>
  // When this user put off Hem's ask whether the agent may ask the company,
  // keyed per company (companyId -> ISO timestamp, lib/questions/consent).
  // Hides the ask for this person only; the company's answer is not touched.
  agent_questions_not_now?: Record<string, string>
  // The move whose receipt this user closed on Hem, keyed per company
  // (companyId -> ISO timestamp of that move, lib/providers/move-receipt.ts):
  // it is shown again only when something newer has been moved.
  move_receipt_closed?: Record<string, string>
  // When this user answered Hem's offer of a weekly run, scheduled or not now,
  // keyed per company (companyId -> ISO timestamp, lib/worklist/hem-step).
  weekly_run_answered?: Record<string, string>
  // The day and time this user last asked Claude to run every week, keyed per
  // company (companyId -> choice, lib/agent-skills/routine.ts). What was asked
  // for, never proof that it runs: Claude holds the schedule, and a run is seen
  // when it reaches Accounted (lib/agent-skills/unattended-run.ts).
  weekly_run_choice?: Record<string, { day: string; time: string }>
  // Hem's blocks as this user ordered them and the ones shown, keyed per
  // company (companyId -> choice, lib/hem/blocks.ts). Null in a patch goes
  // back to the default.
  hem_blocks?: Record<string, { order: string[]; on: string[] } | null>
  // The pages this user's own AI built, linked on Hem, keyed per company
  // (companyId -> name and link, lib/hem/pages.ts). Never what a page shows.
  hem_pages?: Record<string, Array<{ title: string; url: string }>>
  // The newest mailed file this user has seen not saved, keyed per company
  // (companyId -> ISO timestamp of its arrival, lib/inkorg/unsaved-arrivals):
  // the line at the top of Inkommande shows only what came in after it.
  inbox_unsaved_seen?: Record<string, string>
  // When this user answered the Inkorg's start step (where the books here
  // begin), keyed per company (companyId -> ISO timestamp,
  // lib/transactions/books-start-rows.ts): it is not asked again.
  inkorg_start_answered?: Record<string, string>
  // When this user closed the Inkorg's first-visit card that asks for the
  // bank, the mail and the other sources, keyed per company (companyId ->
  // ISO timestamp, lib/kallor/sources.ts firstRunDue): it is not shown again.
  kallor_intro_closed?: Record<string, string>
  // When this user put off the one suggestion over Källor ("Inte nu"), keyed
  // per company (companyId -> ISO timestamp, lib/kallor/sources.ts
  // kallorSuggestion).
  kallor_hint_closed?: Record<string, string>
  // When this user put off Hitta's line that offers to connect the mail
  // ("Inte nu"), keyed per company (companyId -> ISO timestamp,
  // components/decision-inbox/HittaMailLine.tsx).
  hitta_mail_hint_closed?: Record<string, string>
  // When this user closed the Inkorg's line about the pages it took in (Att
  // bokföra, Att godkänna, Frågor; lib/worklist/inkorg-moved.ts): ISO
  // timestamp. Per user, not per company: it is the menu that changed.
  inkorg_moved_seen?: string
  // One-time Discord invite card (components/community/DiscordInviteCard):
  // ISO timestamp of when the user closed it or clicked through. Per user,
  // not per company: it is one community.
  discord_invite_dismissed_at?: string
  // The floating support button (components/support/SupportAskTrigger)
  // hidden by this person, with its X or under Inställningar > Ditt konto.
  // Its own choice: hide_assistant_fab is the built-in assistant's button.
  support_fab_hidden?: boolean
  // Favoriter (lib/navigation/favorites): the hrefs of the menu rows this
  // person pinned, in the order they were added. Per person, not per company:
  // the sidebar draws only the ones the open company's menu shows.
  nav_favorites?: string[]
  // The area sidebar hidden by this person (components/dashboard/
  // use-nav-side-hidden), so the page takes the panel's whole width; the
  // rail stays. Per person, for every company and device.
  nav_side_hidden?: boolean
  // Row density of the verifikat list (components/bookkeeping/
  // JournalEntryList). Per person, for every company and device: a sign-out
  // empties the browser's storage, so it is kept here.
  journal_density?: 'compact' | 'comfortable'
  // The Inkorg focus view's "Så bokförs den" fold as this person last left
  // it (components/inkorg/use-booking-fold-memory.ts): whoever opens the
  // lines before booking sees them open on every document after.
  inkorg_booking_open?: boolean
  // Startsida, keyed per company (companyId -> start page id,
  // lib/company/start-page.ts): where a sign-in or a company switch lands
  // when nothing asked for another page. Read through storedStartPages: an
  // id this build does not know reads as no choice.
  start_page?: Record<string, string>
  // The share of the width the underlag takes beside a booking form
  // (components/bookkeeping/DocumentSplit, lib/documents/viewer/split.ts),
  // 0.3 to 0.7, once the person has dragged; null or absent is the automatic
  // layout. Per person, for every company and device.
  document_split?: number | null
  // The order of the byrå's client list (Klienter, lib/clients/aggregate.ts
  // CLIENT_SORTS): urgency, the byrå's customer number, or name. Per person,
  // for every byrå and device. Read through readClientSort: a value this build
  // does not know reads as urgency.
  client_sort?: 'urgent' | 'client_number' | 'name'
  // Ditt utseende: the chosen palette and the palettes this person made, by
  // id (lib/theme/account-look.ts). Written by the route from a LookChange.
  look?: import('@/lib/theme/look-record').AccountLook
}

export type AgentPanelMode = 'docked' | 'floating'

// Viewport pixels of the undocked assistant window.
export interface AgentPanelFloatRect {
  x: number
  y: number
  w: number
  h: number
}

export interface AgentPanelState {
  mode?: AgentPanelMode
  dock_width?: number
  float?: AgentPanelFloatRect
}

// Transaction categories
export type TransactionCategory =
  | 'income_services'
  | 'income_products'
  | 'income_other'
  | 'expense_equipment'
  | 'expense_software'
  | 'expense_travel'
  | 'expense_office'
  | 'expense_marketing'
  | 'expense_professional_services'
  | 'expense_education'
  | 'expense_representation'
  | 'expense_consumables'
  | 'expense_vehicle'
  | 'expense_telecom'
  | 'expense_bank_fees'
  | 'expense_card_fees'
  | 'expense_currency_exchange'
  | 'expense_other'
  | 'private'
  | 'uncategorized'

// Customer types for VAT handling
export type CustomerType =
  | 'individual'        // Swedish private person
  | 'swedish_business'  // Swedish company
  | 'eu_business'       // EU company (needs VAT validation)
  | 'non_eu_business'   // Non-EU company

// Invoice status
// 'written_off': a konstaterad kundförlust removed the claim from 1510
// (lib/customer-loss). Entered and left only through record_invoice_write_off.
export type InvoiceStatus =
  | 'draft'
  | 'sent'
  | 'paid'
  | 'partially_paid'
  | 'overdue'
  | 'cancelled'
  | 'credited'
  | 'written_off'

// Invoice document type
export type InvoiceDocumentType = 'invoice' | 'proforma' | 'delivery_note' | 'quote'

/**
 * What the invoice PDF and the invoice email can print: an invoice row's own
 * document, or the order confirmation made from a sales order
 * (lib/sales-orders/order-confirmation.ts). Never a stored document_type.
 */
export type PrintedDocumentType = InvoiceDocumentType | 'order_confirmation'

// Offert decision. Lives in invoices.quote_status for document_type 'quote'
// only; the lifecycle column `status` keeps meaning draft / sent / cancelled.
// "expired" is never stored: derive it with isQuoteExpired() (lib/invoices/quote-status.ts).
export type QuoteStatus = 'open' | 'accepted' | 'declined'

// Supplier types
export type SupplierType = 'swedish_business' | 'eu_business' | 'non_eu_business'

// Supplier invoice status
// 'reversed' marks a credit note whose journal entry was storno-reversed via
// "Ångra kreditering". The row is preserved (BFL 7 kap) rather than hard-deleted.
export type SupplierInvoiceStatus = 'registered' | 'approved' | 'paid' | 'partially_paid' | 'overdue' | 'disputed' | 'credited' | 'reversed'

// What an EU supplier's reverse-charge invoice bought: goods (ruta 20) or
// services (ruta 21). supplier_invoices.reverse_charge_kind; NULL = services.
export const SUPPLIER_INVOICE_REVERSE_CHARGE_KINDS = ['eu_goods', 'eu_services'] as const
export type SupplierInvoiceReverseChargeKind = (typeof SUPPLIER_INVOICE_REVERSE_CHARGE_KINDS)[number]

// VAT treatment
export type VatTreatment =
  | 'standard_25'       // 25% Swedish VAT
  | 'reduced_12'        // 12% reduced rate
  | 'reduced_6'         // 6% reduced rate
  | 'reverse_charge'    // EU reverse charge (0%)
  | 'reverse_charge_domestic' // Domestic reverse charge, construction services (0%, ruta 41)
  | 'export'            // Non-EU export (0%)
  | 'exempt'            // VAT exempt
  | 'outside_scope'     // No Swedish VAT: not a supply made in Sweden (dröjsmålsränta on a räntefaktura, no ruta)
  | 'foreign_registration' // Made under a VAT registration in another country (invoices.vat_registration_id, no ruta)

/**
 * The moms a learned counterparty template stores: a treatment, or 'unknown'
 * for moms its bookings carried that is no one Swedish rate of the net (a
 * mixed invoice). Such a template books no moms of its own and is never
 * booked without a review (lib/bookkeeping/counterparty-templates.ts).
 */
export type TemplateVatTreatment = VatTreatment | 'unknown'

// Accounting method (bokföringsmetod)
export type AccountingMethod = 'accrual' | 'cash'

// Moms reporting period
export type MomsPeriod = 'monthly' | 'quarterly' | 'yearly'
export type TaxFilingMethod = 'electronic' | 'paper'

// Reconciliation method
export type ReconciliationMethod = 'auto_exact' | 'auto_date_range' | 'auto_reference' | 'auto_fuzzy' | 'manual'

// Processing history (behandlingshistorik): event-driven audit trail per BFNAR 2013:2 kap 8

/**
 * Who an event in processing_history names (the actor JSONB's `type`).
 * 'service_account': a service account's key (lib/service-accounts), with the
 * key's id and the account's name as the label, where a person's key records
 * 'api_key'. Kept in step with heal_cash_account_twins, the one SQL function
 * that checks the list (migration 20261016130000).
 */
export type ProcessingHistoryActorType = 'user' | 'system' | 'llm' | 'cron' | 'api_key' | 'service_account'

export interface ProcessingHistoryActor {
  type: ProcessingHistoryActorType
  id: string
  label?: string
}

export type ProcessingHistoryAggregateType =
  | 'Document'
  | 'BankTransaction'
  | 'MatchProposal'
  | 'Verifikation'
  | 'CounterpartyTemplate'
  | 'Period'
  | 'Migration'
  | 'System'
  | 'Invoice'
  | 'SupplierInvoice'

// Bank connection status
// 'pending_selection' = PSD2 consent granted, awaiting user to pick which
// accounts to actually sync. No transactions are pulled in this state.
export type BankConnectionStatus = 'pending' | 'pending_selection' | 'active' | 'expired' | 'revoked' | 'error'

// Currency types
/**
 * Currencies the app can book. Single source for every TS list: the Zod
 * schema, the form dropdowns and the MCP tool schemas all derive from this
 * tuple. Must match the seed of public.currencies (supabase/migrations), and
 * every foreign member needs a rate source in RIKSBANKEN_CURRENCIES
 * (lib/currency/riksbanken.ts), which is the wider set a rate exists for;
 * lib/currency/__tests__/currencies.test.ts pins both.
 */
export const CURRENCIES = ['SEK', 'EUR', 'USD', 'GBP', 'NOK', 'DKK', 'CHF', 'CAD', 'AUD'] as const
export type Currency = (typeof CURRENCIES)[number]
/** Currencies that need an exchange rate to reach SEK. */
export const FOREIGN_CURRENCIES: readonly Currency[] = CURRENCIES.filter((c) => c !== 'SEK')

/**
 * The one payment QR code an invoice PDF prints (migration 20261004004343).
 * company_settings.invoice_qr_mode is the company default; invoices.qr_mode
 * overrides it per invoice (null inherits). auto = Swish to a private
 * customer when usable, else the bank-app QR, else Swish, else the payment
 * link; an explicit mode that cannot be printed prints none
 * (lib/invoices/payment-qr.ts says why). Must match the CHECK constraints.
 */
export const INVOICE_QR_MODES = ['auto', 'bank_app', 'swish', 'payment_link', 'none'] as const
export type InvoiceQrMode = (typeof INVOICE_QR_MODES)[number]

/**
 * The invoice PDF's layout (company_settings.invoice_layout, migration
 * 20261201224712): standard, or one of two variants that arrange the
 * identity band and rule the line table differently
 * (lib/invoices/pdf/styles.ts: INVOICE_LAYOUT_SPECS). Every layout prints
 * the same fields. Must match the CHECK constraint.
 */
export const INVOICE_LAYOUTS = ['standard', 'letter', 'centered'] as const
export type InvoiceLayout = (typeof INVOICE_LAYOUTS)[number]

/**
 * The size of the company logo on the invoice PDF
 * (company_settings.invoice_logo_size): which slot the logo is scaled to fit
 * (lib/invoices/pdf/geometry.ts: LOGO_SLOTS). Must match the CHECK constraint.
 */
export const INVOICE_LOGO_SIZES = ['small', 'standard', 'large'] as const
export type InvoiceLogoSize = (typeof INVOICE_LOGO_SIZES)[number]

/**
 * A further look for the company's invoices and quotes, besides the standard
 * one in company_settings (invoice_designs, lib/invoices/invoice-designs.ts).
 */
export interface InvoiceDesign {
  id: string
  company_id: string
  name: string
  /** null: the company's logo. */
  logo_url: string | null
  show_logo: boolean
  logo_size: InvoiceLogoSize
  primary_color: string
  accent_color: string
  /** 'Custom' is the font the company uploaded. */
  font_family: InvoiceFontFamily
  layout: InvoiceLayout
  header_text: string | null
  footer_text: string | null
  archived_at: string | null
  created_at: string
  updated_at: string
}

export interface InvoicePaymentAccount {
  bank_name: string | null
  clearing_number: string | null
  account_number: string | null
  bankgiro: string | null
  plusgiro: string | null
  swish: string | null
  iban: string | null
  bic: string | null
  /**
   * Foreign non-IBAN routing: ABA routing number (USD), sort code (GBP),
   * BSB (AUD) or a comparable national bank code. Only meaningful together
   * with foreign_account_number + bic on a non-SEK account.
   */
  bank_code?: string | null
  /** Foreign account number for non-IBAN countries (US/UK/AU/CA style). */
  foreign_account_number?: string | null
}

// Editable invoice email texts (standard invoices only; sv + en).
// Missing / whitespace-only fields fall back to the hardcoded defaults in
// lib/email/invoice-templates.ts. Supports the fixed placeholder set
// {fakturanummer} {kundnamn} {förnamn} {företag} {förfallodatum} {belopp}.
export interface InvoiceEmailTextOverrides {
  subject?: string
  greeting?: string
  body?: string
  signoff?: string
}

export interface InvoiceEmailTexts {
  sv?: InvoiceEmailTextOverrides
  en?: InvoiceEmailTextOverrides
}

// Editable reminder email texts per reminder level (Swedish only), stored in
// company_settings.reminder_text_overrides. The sender that read them was
// removed in Plan 2 step 18; the column and its settings schema remain.
// Supports the fixed placeholder set {fakturanummer} {kundnamn} {förnamn}
// {företag} {fakturadatum} {förfallodatum} {belopp} {dagar}. TEXT only:
// reminder fee and interest math are unaffected (Lag 1981:739 caps the
// påminnelseavgift at 60 kr; the 450 kr förseningsersättning is out of scope).
export interface ReminderTextOverride {
  subject?: string
  body?: string
}

export interface ReminderTextOverrides {
  level_1?: ReminderTextOverride
  level_2?: ReminderTextOverride
  level_3?: ReminderTextOverride
}

export type InvoiceFontFamily =
  | 'Helvetica'
  | 'Times-Roman'
  | 'Courier'
  | 'Source Sans 3'
  | 'Source Serif 4'
  | 'Custom'

// Company Settings
export interface CompanySettings {
  id: string
  user_id: string
  company_id: string

  // Entity info
  entity_type: EntityType
  company_name: string | null
  org_number: string | null
  // The company's own GLN (Peppol scheme 0088). A company whose org number
  // is the owner's personnummer sends its e-invoices with it as sender id
  // (peppolSenderParticipant). Optional in TS: a row read before the column's
  // migration has it absent, which reads as no GLN.
  peppol_gln?: string | null

  // Address
  address_line1: string | null
  address_line2: string | null
  postal_code: string | null
  city: string | null
  country: string
  /** Säte: the municipality the company is registered in (SCB Säteskommun
   *  at creation). Printed as säte in the annual report; not the postal
   *  town, which is `city`. Null until known. */
  registered_office?: string | null

  // Contact
  phone: string | null
  email: string | null
  website: string | null

  // Tax registration
  pays_salaries: boolean
  // null = never attested; deadline generation falls back to pays_salaries.
  employer_registered?: boolean | null
  employer_seasonal?: boolean
  f_skatt: boolean
  vat_registered: boolean
  // The small-business exemption of ML 18 kap. (momsbefriad), read only when
  // vat_registered is false: it decides the VAT notice on the company's
  // invoices (deriveInvoiceVatHeader). Optional in TS: a row read before the
  // column's migration has it absent, which keeps the generic notice.
  vat_small_business_exemption?: boolean
  vat_number: string | null
  moms_period: MomsPeriod | null
  periodisk_sammanstallning_period: 'monthly' | 'quarterly'
  vat_taxable_base_over_40m: boolean
  vat_has_eu_trade: boolean
  vat_filing_method: TaxFilingMethod
  periodisk_sammanstallning_enabled: boolean
  periodisk_sammanstallning_filing_method: TaxFilingMethod
  // Annual kontrolluppgifter (KU10/KU20/KU31) reminder, due 31 January.
  kontrolluppgifter_enabled: boolean
  // Begäran om utbetalning reminder (ROT/RUT and grön teknik), due 31
  // January after the payment year (Lag 2009:194 8 § for ROT/RUT; the same
  // 31 January rule for grön teknik per Skatteverket). Rows are only
  // generated for years that actually have paid deduction invoices. The
  // column name is kept for wire stability.
  rot_rut_enabled: boolean
  // Long-tail deadlines, explicit opt-in only ("Fler deadlines" in tax
  // settings). OSS/IOSS are EU-law deadlines that never move to the next
  // banking day.
  oss_enabled: boolean
  ioss_enabled: boolean
  intrastat_enabled: boolean
  punktskatt_enabled: boolean
  fyllnadsinbetalning_enabled: boolean

  // Tax contact (SKV-filings, periodisk sammanställning, AGI, etc.)
  tax_contact_name: string | null
  tax_contact_phone: string | null
  tax_contact_email: string | null

  // Fiscal year
  fiscal_year_start_month: number  // 1-12
  // Transient first-year fields (used during onboarding, not persisted in DB)
  is_first_fiscal_year?: boolean
  first_year_start?: string
  first_year_end?: string

  // Preliminary tax
  preliminary_tax_monthly: number | null
  /**
   * First förfallodag of the debiterad preliminärskatt per Skatteverket's
   * decision (YYYY-MM-DD). No F-skatt payment deadline is generated for a
   * month before it. Null: none.
   */
  preliminary_tax_first_due_date?: string | null
  /**
   * Last day of Skatteverket's befrielse from särskild uppgift (SFL 33 kap.
   * 4 §, SKV 2501), YYYY-MM-DD: no INK3 deadline for a räkenskapsår that
   * ends on or before it. Null: no decision.
   */
  ink3_exempt_through?: string | null
  /**
   * A förening whose duty depends on its income (ideell förening, SFL 30 kap.
   * 4 § 2-4): whether it files an inkomstdeklaration. False moves helårsmoms
   * to the 26 kap. 33 § date and makes the INK3 row the särskild uppgift.
   * Null: not answered.
   */
  income_return_required?: boolean | null
  /**
   * An enskild firma's byrå has byråanstånd for its helårsmoms (SFL 36 kap.
   * 6 §): without EU trade it is due 26 June instead of 12 May. Null or
   * false: none.
   */
  vat_byraanstand?: boolean | null
  /**
   * Whether the company applies förenklad vinstmarginalbeskattning (ML
   * 2023:200 20 kap. 14 §) on its VMB accounts: true carries a period's VMB
   * purchases above its sales, per momssats, into the next period's purchases
   * (20 kap. 15 §, lib/reports/vat-vmb-forenklad.ts); false does not. Null: not
   * answered, and a negative margin is declared as 0 and shown, as with false.
   */
  vat_vmb_forenklad?: boolean | null

  // Share capital per Bolagsverket (aktiekapital note in the annual report).
  // Kvotvärde is derived as aktiekapital / antal_aktier, never stored.
  aktiekapital?: number | null
  antal_aktier?: number | null

  // Bank details for invoices
  bank_name: string | null
  clearing_number: string | null
  account_number: string | null
  bankgiro: string | null
  plusgiro: string | null
  swish: string | null
  iban: string | null
  bic: string | null
  // Swedbank's own ids for pain.001 files (MIG 2.0): the SignerID goes in
  // InitgPty, the Corporate Pay agreement id in Dbtr/Id. Read only when the
  // company's bank resolves to Swedbank (lib/payments/swedbank.ts).
  swedbank_signer_id?: string | null
  swedbank_corporate_pay_id?: string | null
  // Nordea's Signer ID for pain.001 files: InitgPty with SchmeNm CUST. Read
  // only when the company's bank resolves to Nordea (lib/payments/nordea.ts).
  nordea_signer_id?: string | null
  // Nordea's CCM agreement id for pain.001 files: Dbtr with SchmeNm BANK.
  // Read only when the company's bank resolves to Nordea.
  nordea_agreement_id?: string | null
  // Foreign non-IBAN routing, only ever populated on the render-time copy
  // produced by companyWithInvoicePaymentAccount (never a DB column).
  bank_code?: string | null
  foreign_account_number?: string | null
  // Invoice payment instructions keyed by the currency they can receive.
  // Legacy bank fields above remain the SEK fallback for older companies.
  invoice_payment_accounts?: Partial<Record<Currency, InvoicePaymentAccount>>

  // Accounting method
  /** Capitalise finansiella leasingavtal (K3 20.5) instead of the 20.29 relief (default off). */
  finance_lease_capitalisation?: boolean
  accounting_method: AccountingMethod
  // #967: when true (accrual only), registering supplier invoices / sending
  // customer invoices does NOT book them; booking is a separate explicit step.
  defer_invoice_booking?: boolean
  /** Revalue open foreign-currency items at each month end, reversed the next day (default off). */
  fx_revaluation_monthly?: boolean
  /**
   * One click on a bank row's suggestion books it without a review when the
   * direct-booking policy allows it (default on). Off: every suggestion
   * opens a review (lib/transactions/direct-booking.ts, accounted#130).
   */
  direct_booking_enabled?: boolean
  /**
   * An incoming payment that names one open customer invoice by its OCR or
   * invoice number is booked against it on arrival, without a person
   * (default off; lib/invoices/customer-payment-auto-book.ts).
   */
  auto_book_customer_payments?: boolean

  // Invoice settings
  invoice_prefix: string | null
  next_invoice_number: number
  // Starting ankomstnummer for the supplier-invoice (leverantorsfaktura)
  // series. Acts as a floor: get_next_arrival_number returns
  // GREATEST(MAX(arrival_number)+1, next_arrival_number). Defaults to 1.
  next_arrival_number: number
  next_delivery_note_number: number
  // Offert series (OF-nnn), allocated at insert by generate_quote_number.
  next_quote_number: number
  invoice_default_days: number
  invoice_default_notes: string | null
  // Default "Vår referens": pre-fills the per-invoice our_reference field.
  default_our_reference: string | null

  // Bookkeeping lock
  bookkeeping_locked_through: string | null
  auto_lock_period_days: number | null

  // Voucher series
  default_voucher_series: string
  /**
   * Per-source-type default voucher series map. Keys are
   * JournalEntrySourceType values; values are single uppercase letters A-Z.
   * Resolved by `lib/bookkeeping/voucher-series-resolver.ts`. Defaults to
   * all "A" entries; users can override per source via the bookkeeping
   * settings UI.
   */
  default_voucher_series_per_source_type: Partial<Record<JournalEntrySourceType, string>>
  /**
   * Company-defined display names per series letter ({"L": "Lön"}). Keys are
   * single uppercase letters A-Z, values 1 to 40 characters. Resolved by
   * `voucherSeriesLabel()` in `lib/bookkeeping/voucher-series-resolver.ts`,
   * which falls back to the Swedish presets. Display only: the booking
   * engine never reads it.
   */
  voucher_series_labels: Partial<Record<string, string>>
  /**
   * The series a voucher takes when its underlag is a receipt, whatever the
   * door (lib/bookkeeping/receipt-voucher-series.ts); one letter A-Z, null
   * follows the voucher's type. Optional: absent on a database without the
   * column yet (20261204160000).
   */
  receipt_voucher_series?: string | null

  // Most recently picked BAS account for supplier invoice payments: used to
  // default the mark-paid dialog so repeat payments don't force re-picking.
  last_supplier_payment_account: string | null

  // Invoice PDF settings
  ore_rounding: boolean
  invoice_show_ocr: boolean
  // The OCR reference carries Bankgirot's length digit before the check
  // digit (lib/invoices/ocr-reference.ts). Optional in TS: a row read before
  // the column's migration has it absent, which prints the plain form.
  invoice_ocr_length_digit?: boolean
  invoice_show_bankgiro: boolean
  invoice_show_plusgiro: boolean
  invoice_show_swish: boolean
  // Superseded by invoice_qr_mode: still accepted by the settings APIs, no
  // longer read when rendering an invoice.
  invoice_show_payment_qr: boolean
  // The one payment QR code invoices print (default 'auto'); invoices.qr_mode
  // overrides it per invoice.
  invoice_qr_mode: InvoiceQrMode
  invoice_show_logo: boolean
  // Print the article number column on the invoice PDF and send it as the
  // seller's item identifier in the e-invoice (default false, crm#1084).
  invoice_show_article_number?: boolean
  // Print the invoice's project (code and name) as its own row under Vår
  // referens on the invoice PDF (default false). Optional in TS: a row read
  // before the column's migration has it absent, which prints no row.
  invoice_show_project?: boolean
  // The org number on invoices to private persons (default true). Only an
  // enskild firma without VAT registration may turn it off
  // (lib/invoices/seller-org-number.ts). Optional in TS: absent on a row read
  // before the column's migration, which prints it.
  invoice_show_org_number?: boolean
  invoice_show_company_name: boolean
  invoice_company_name_position: 'header' | 'footer'
  invoice_late_fee_text: string | null
  invoice_credit_terms_text: string | null
  // The English texts of the two above, printed on an invoice to an
  // English-language customer; null or blank prints the Swedish text
  // (lib/invoices/fine-print.ts, crm#1735). Optional: absent on a row read
  // before migration 20261109183000.
  invoice_late_fee_text_en?: string | null
  invoice_credit_terms_text_en?: string | null

  // Opt-in for the invoice payment-link feature (default false): shows the
  // payment-link field in the invoice editor and enables automatic Stripe
  // payment links on send. Enforced server-side in
  // lib/extensions/payment-links.ts, not just in the UI.
  invoice_payment_links_enabled: boolean
  // The ways invoices go out, in the order the editor tries them
  // (lib/invoices/send-order.ts); null = no order chosen. Optional in TS: a
  // row read before the column's migration has it absent.
  invoice_send_order?: string[] | null

  // Invoice branding (per-company colors, font, optional header/footer text).
  // Defaults preserve the legacy hardcoded palette so unbranded companies
  // render identically to the pre-branding template.
  invoice_primary_color: string  // hex #RRGGBB, default '#1a1a1a'
  invoice_accent_color: string   // hex #RRGGBB, default '#666666'
  invoice_font_family: InvoiceFontFamily
  invoice_custom_font_path: string | null
  invoice_custom_font_name: string | null
  invoice_header_text: string | null
  invoice_footer_text: string | null
  // The PDF layout (INVOICE_LAYOUTS). Optional in TS: a row read before the
  // column's migration has it absent, and renders as standard.
  invoice_layout?: InvoiceLayout
  // The logo's size on the PDF (INVOICE_LOGO_SIZES). Optional in TS for the
  // same reason; absent renders as standard.
  invoice_logo_size?: InvoiceLogoSize

  // Editable invoice email texts. null = all defaults.
  invoice_email_texts: InvoiceEmailTexts | null
  // The plain invoice email: only greeting, message and sign-off beside the
  // PDF (default false). Optional in TS: absent on a row read before the
  // column's migration, which sends the full email.
  invoice_email_simple?: boolean
  // The company logo (logo_url) under the invoice email's sign-off (default
  // false). Optional in TS: absent on a row read before the column's
  // migration, which shows no logo.
  invoice_email_show_logo?: boolean
  // Fixed invoice-email recipients. null and [] both mean no fixed copies
  // (the company-email fallback ended with migration 20260914110000).
  invoice_email_cc_addresses?: string[] | null
  invoice_email_bcc_addresses?: string[] | null
  // Reply-To for customer-facing invoice mail. null falls back to the company
  // email, then to the sending user (resolveInvoiceReplyTo).
  invoice_email_reply_to?: string | null

  // Automation
  send_invoice_reminders: boolean
  /** When send_invoice_reminders last went on (trigger-maintained); null while off. */
  reminders_enabled_at?: string | null
  /** When automatic reminder sending went on (set by Accounted only); null: each batch waits for approval. */
  reminders_automatic_at?: string | null
  /** Who turned automatic reminder sending on. */
  reminders_automatic_by?: string | null
  /** The highest level sent without approval while automatic sending is on: 1 the first reminder only, 3 or null all. */
  reminders_automatic_max_level?: number | null
  reminder_days_level_1: number
  reminder_days_level_2: number
  reminder_days_level_3: number
  // Editable reminder email texts per level. null = all defaults.
  reminder_text_overrides: ReminderTextOverrides | null

  // Reminder surcharges (dröjsmålsränta + lagstadgad påminnelseavgift)
  reminder_fee_enabled: boolean
  reminder_fee_amount: number
  reminder_interest_rate_override: number | null

  // Logo
  logo_url: string | null

  // Onboarding
  onboarding_step: number
  onboarding_complete: boolean
  initial_setup_path?: InitialSetupPath | null
  initial_setup_completed_at?: string | null
  initial_setup_dismissed_at?: string | null

  // Sector
  sector_slug: string | null

  // Dimensions (kostnadsställe/projekt): UI-visibility toggle only, never
  // load-bearing for correctness. Free tier (product decision 2026-07-02).
  dimensions_enabled: boolean
  /** What agents learn waits for a person's approval (gnubok_remember_fact stages it). Owner or admin, in the app only. */
  agent_memory_requires_approval?: boolean
  /** Whether Accounted's question agent may ask the company, in the app and on WhatsApp (lib/questions/consent.ts). Owner or admin, in the app only. */
  agent_questions_allowed?: boolean
  /** When that was last answered, yes or no; null until someone has. */
  agent_questions_decided_at?: string | null
  /** Who last answered it. */
  agent_questions_decided_by?: string | null

  // Körjournal (mileage log): UI-visibility toggle only, never load-bearing
  // for correctness. The nav row also shows when mileage_trips rows exist.
  mileage_enabled: boolean

  // Kundorder (sales orders): UI-visibility toggle only, never load-bearing
  // for correctness (the /sales-orders pages and APIs work regardless).
  sales_orders_enabled: boolean

  // Invoice document type toggles (migration 20260912190000): hide the
  // optional invoice kinds from the UI for companies that never use them.
  // Default true. UI-visibility only, never load-bearing for correctness:
  // existing documents stay listed and the API/MCP work regardless.
  quotes_enabled: boolean
  proforma_enabled: boolean
  recurring_invoices_enabled: boolean
  self_billing_enabled: boolean
  // Self-billing on the purchase side (migration 20261022130000, crm#1367):
  // the series our självfakturor are numbered in (prefix + at least three
  // digits, assigned by the insert trigger) and the acceptance clause the
  // document prints (null = the built-in text). Optional: narrow selects and
  // rows read before the migration do not carry them.
  self_billing_prefix?: string
  next_self_billing_number?: number
  self_billing_acceptance_text?: string | null
  // Per-company counter behind generate_sales_order_number (OR-<n>).
  next_sales_order_number?: number

  // Salary payments (migration 20260508120000 + 20260703190000).
  // preferred_payment_format defaults to 'pain001' - Bankgirot Lön is
  // retired by the banks during 2026.
  preferred_payment_format: 'bg_lb' | 'pain001'
  salary_pay_day: number
  salary_default_bank: 'swedbank' | 'seb' | 'handelsbanken' | 'nordea' | 'other' | null
  // Öresavrundning (migration 20260813143000): round each net payout up to
  // whole kronor; the 0-99 öre diff books on 3740 via a derived line item.
  salary_net_rounding: boolean
  // Payslip sections on the copy the employee receives (migration
  // 20260930200000): Arbetsgivarkostnad and Beräkningsunderlag. Default true;
  // the employer's own view always prints both (build-payslip-data).
  salary_payslip_show_employer_cost: boolean
  salary_payslip_show_breakdown: boolean
  // Regionalt stöd (migration 20261026110000): the company has a fast
  // driftställe in a stödområde (lag 2001:1170); employees.regional_support
  // says who works there. Both are snapshotted into each run's
  // calculation_params at :calculate (lib/salary/regional-support.ts).
  salary_regional_support: boolean
  // The company's tjänsteställe for the arbetsgivardeklaration (migration
  // 20261211152913, lib/salary/agi/workplace.ts): fält 245 and 246 for an
  // employee without an answer of their own. Both or neither; absent until
  // the migration has run.
  agi_workplace_street?: string | null
  agi_workplace_city?: string | null
  // Avvikelseperiod (migration 20260918120000): the month a new salary run
  // reads absence and worked days from. 'previous_month' is the common
  // Swedish setup (innevarande månads lön, föregående månads avvikelser).
  salary_deviation_period: 'same_month' | 'previous_month'
  // The month's draft salary run created by itself (migration
  // 20261213201000, lib/salary/auto-run.ts): days before salary_pay_day, and
  // the person it is created as. Null: off; absent until the migration ran.
  salary_auto_run_days_before?: number | null
  salary_auto_run_by?: string | null
  // Semesterår basis (migration 20260713122000): 'statutory_apr_mar'
  // (Semesterlagen 3 §, a new company's default since 20261124191700) or
  // 'calendar' (Jan to Dec, under a kollektivavtal). Cannot change while
  // open vacation-ledger rows exist.
  salary_vacation_year_basis: 'calendar' | 'statutory_apr_mar'
  // Calculation conventions (migration 20260919120100): jsonb validated by
  // SalaryCalculationPolicySchema (lib/salary/calculation-policy.ts). The
  // column default is {} = every convention at its default = the historical
  // engine; the API stores the full object.
  salary_calculation_policy?: Partial<import('@/lib/salary/calculation-policy').SalaryCalculationPolicy>
  // How the semesterlöneskuld is booked (migration 20261027213121): 'accrual'
  // (the default, trued up at the semesterårsavslut) or 'remeasure' (every
  // run books the difference to the computed liability). Changed only
  // through POST /api/salary/vacation-liability/method, which books the
  // catch-up first.
  salary_vacation_liability_method?: import('@/lib/salary/vacation-liability-method').VacationLiabilityMethod
  /** The ledger account the skattekonto runs on (lib/skatteverket/skattekonto-account.ts); null until chosen or derived. */
  skattekonto_account?: string | null
  /** false: the skattekonto is not run in the books (lib/company/skattekonto-in-books.ts). */
  skattekonto_in_books?: boolean

  // Sandbox
  is_sandbox: boolean

  // Timestamps
  created_at: string
  updated_at: string
}

// Bank Connection
export interface BankConnection {
  id: string
  user_id: string
  company_id: string

  bank_name: string
  provider: string

  // Enable Banking specific
  session_id: string | null
  authorization_id: string | null

  // Account info
  accounts_data: BankAccount[]

  // Status
  status: BankConnectionStatus

  // PSD2 PSU type chosen at authorization. Reused on reconnect so consent
  // renewals keep the account type that actually worked. NULL on legacy rows.
  psu_type: 'personal' | 'business' | null

  // Consent
  consent_expires: string | null
  last_synced_at: string | null
  error_message: string | null

  // Initial-sync metadata. initial_sync_completed_at gates the cron's
  // first-sync 90-day backfill path independently of last_synced_at, so
  // a manual "Sync now" doesn't permanently lose the deep backfill window.
  // The returned-date columns power the "we requested X but got Y" UI when
  // an ASPSP truncates history below the requested window.
  initial_sync_completed_at: string | null
  initial_sync_requested_from: string | null
  initial_sync_returned_min_date: string | null
  initial_sync_returned_max_date: string | null
  initial_sync_lookback_days: number | null

  created_at: string
  updated_at: string
}

export interface BankAccount {
  uid: string  // Enable Banking account UID
  iban: string | null
  name: string | null
  currency: Currency
  balance: number | null
  balance_updated_at?: string | null
}

// Cash account: first-class entity for ledger-account routing decisions.
// Backed by the cash_accounts table; bank_connections.accounts_data remains
// the source for PSD2 sync metadata + UI display until a follow-up migration
// drops it 30 days after this PR.
export type CashAccountSource = 'enable_banking' | 'open_payments' | 'manual' | 'sie_import'

/**
 * What a customer pays to. Lives on cash_accounts (migration 20260904010000)
 * and is the single source for the payee printed on customer invoices; the
 * per-currency map on company_settings is a trigger-maintained mirror of the
 * default account per currency.
 */
export interface CashAccountPayeeFields {
  // The bank name printed with the payment details. Not the bank the account
  // belongs to: that is bank_connections.bank_name, read through
  // lib/cash-accounts/labels.ts. A backfill or an admin may put a payee on
  // another account than the one it names.
  bank_name: string | null
  clearing_number: string | null
  account_number: string | null
  bankgiro: string | null
  plusgiro: string | null
  swish: string | null
  iban: string | null
  bic: string | null
  bank_code: string | null
  foreign_account_number: string | null
}

export interface CashAccount extends CashAccountPayeeFields {
  id: string
  company_id: string
  bank_connection_id: string | null
  external_uid: string | null    // PSD2 StoredAccount.uid
  // Raw BBAN from the bank connection (Swedish: clearing + account number,
  // no separator). Prefill only; clearing_number/account_number print.
  bban: string | null
  // The IBAN printed on customer invoices. Separate from `iban` (the bank's
  // identity of the account, written by every sync and used to re-pair on
  // reconnect) so a sync never rewrites an invoice instruction.
  payee_iban: string | null
  // True when the account may be printed as the payee on customer invoices.
  invoice_payee: boolean
  name: string | null
  currency: string                // 3-char ISO; broader than Currency union to
                                  // tolerate future currencies without DB-driven enum drift
  ledger_account: string
  balance: number | null
  available_balance: number | null
  balance_updated_at: string | null
  enabled: boolean
  is_primary: boolean
  source: CashAccountSource
  // Optional verifikationsserie (single letter) for entries booked from this
  // account. null = follow company_settings.default_voucher_series_per_source_type.
  // See 20260902121420_cash_accounts_voucher_series.sql.
  voucher_series: string | null
  // 'card' for a company card on a liability ledger (20261028090000). Every
  // row the database returns carries it (NOT NULL DEFAULT 'bank'); optional
  // here so rows built in code before the column existed still type, and read
  // as 'bank' when absent (isCardCashAccount).
  kind?: CashAccountKind
  // card_issuer: card rows only, who issued the card. card_last4: the last
  // four digits of the cards that pay from the account, on a card or a bank
  // row (20261229160500).
  card_issuer?: CardIssuer | null
  card_last4?: string[] | null
  created_at: string
  updated_at: string
}

/** A bank, till or PSP clearing account, or a company card (liability side). */
export type CashAccountKind = 'bank' | 'card'

/** The card issuers the add-card dialog offers ('other' for the rest). */
export const CARD_ISSUERS = [
  'eurocard',
  'seb_kort',
  'amex',
  'handelsbanken',
  'first_card',
  'danske',
  'swedbank',
  'qred',
  'mynt',
  'pleo',
  'other',
] as const
export type CardIssuer = (typeof CARD_ISSUERS)[number]

/**
 * Which cash account an invoice in `currency` prints as payee when the
 * invoice does not choose one itself. One account may be the default for
 * several currencies (a SEK account with an IBAN is the usual EUR payee).
 */
export interface InvoicePayeeDefault {
  id: string
  company_id: string
  currency: Currency
  cash_account_id: string
  created_at: string
  updated_at: string
}

/**
 * Closed vocabulary for HOW money moved (the payment rail), classified at
 * ingest by classifyTransactionMethod() (lib/transactions/transaction-method.ts).
 * Mirrored by the transactions_transaction_method_check DB constraint
 * (migration 20260808090000): keep the three in sync when adding a value.
 */
export const TRANSACTION_METHODS = [
  'card',
  'transfer',
  'bankgiro',
  'plusgiro',
  'swish',
  'autogiro',
  'e_invoice',
  'international',
  'deposit',
  'withdrawal',
  'salary',
  'fee',
  'interest',
  'adjustment',
] as const

export type TransactionMethod = (typeof TRANSACTION_METHODS)[number]

/**
 * The title a bank row is stored with when its source gave none
 * (normalizeImportedDescription in lib/transactions/external-id.ts, which
 * exports it as FALLBACK_DESCRIPTION). It sits beside the row's type because
 * the ledger reads it too: a row with only this title names no counterparty
 * (namesCounterparty in lib/bookkeeping/counterparty-templates.ts).
 */
export const TRANSACTION_FALLBACK_DESCRIPTION = 'Okänd transaktion'

// Transaction
export interface Transaction {
  id: string
  user_id: string
  company_id: string

  // Source
  bank_connection_id: string | null
  external_id: string | null  // For deduplication

  // The cash account (cash_accounts row) this transaction settled on. Drives
  // per-account bank reconciliation isolation and the correct bank leg when
  // booking. Null on legacy/unresolved rows: callers fall back to currency.
  // See 20260606120000_transactions_cash_account_id.sql.
  cash_account_id: string | null

  // Details
  date: string
  description: string  // Mutable working title: user-editable while unbooked (see PATCH /api/transactions/[id])
  // Bank/PSD2 description captured at ingest, normalized (empty/whitespace and
  // the legacy "Unknown" sentinel map to the Swedish neutral). Never overwritten
  // by user title edits; source for the dedup bridge and the "restore original"
  // action. Null only for rows predating the column.
  original_description: string | null
  // Set when the user has overridden the title; null = still the bank original.
  title_edited_at: string | null
  amount: number  // Positive = income, negative = expense
  currency: Currency

  // For non-SEK transactions
  amount_sek: number | null
  exchange_rate: number | null
  exchange_rate_date: string | null

  // Categorization
  category: TransactionCategory
  is_business: boolean | null  // null = uncategorized

  // Linked invoice (for matching)
  invoice_id: string | null

  // Linked supplier invoice (for matching)
  supplier_invoice_id: string | null

  // Potential invoice match (suggested, not confirmed)
  potential_invoice_id: string | null

  // Potential supplier invoice match (suggested, not confirmed)
  potential_supplier_invoice_id: string | null

  // Potential ROT/RUT payout-request match (suggested, not confirmed): the
  // open begäran whose Skatteverket payout this income row appears to be.
  // Optional: rows fetched before migration 20260904020000 lack the column.
  potential_rot_rut_payout_request_id?: string | null

  // Potential journal-entry match (suggested by the reconciliation sweep, not
  // confirmed). All three set together, or all null; cleared by DB triggers
  // when the row is booked/ignored or the entry is consumed/reversed.
  potential_journal_entry_id?: string | null
  potential_match_method?: string | null
  potential_match_confidence?: number | null

  // Bookkeeping
  journal_entry_id: string | null
  mcc_code: number | null
  merchant_name: string | null

  // Payment rail classified at ingest (or by the 20260808090100 backfill);
  // null = unclassifiable from the source data.
  transaction_method: TransactionMethod | null
  // Raw PSD2 transaction-type codes, verbatim provider evidence for the
  // classification (previously dropped at insert). Null for non-PSD2 sources.
  bank_transaction_code: string | null
  proprietary_bank_transaction_code: string | null

  // Receipt link
  receipt_id: string | null

  // Inbox/upload document pinned to this transaction (pre-categorization).
  // Propagates to document_attachments.journal_entry_id on categorize.
  document_id: string | null

  // Reconciliation
  reconciliation_method: ReconciliationMethod | null

  // User has chosen to suppress this transaction from the bank reconciliation
  // view without booking it. See migration
  // 20260529140000_transactions_is_ignored.sql for the rationale.
  is_ignored: boolean

  // Import tracking
  import_source: string | null
  // The bank_file_imports batch that inserted this row (bank-file CSV/CAMT
  // import paths only). NULL for PSD2/manual/MCP rows and rows imported
  // before migration 20260820071500. Scope key for undo_bank_file_import.
  // Optional like the other late-added columns: older fixtures/readers
  // predate it.
  bank_file_import_id?: string | null
  reference: string | null  // OCR number, Bankgiro reference

  // Counterparty identification from PSD2 (creditor for outflows, debtor for
  // inflows). The own-account transfer detector matches `counterparty_iban`
  // against cash_accounts.iban for the same company. `counterparty_account`
  // is the BG/PG/BBAN fallback for Swedish domestic transfers without IBAN.
  counterparty_iban: string | null
  counterparty_account: string | null

  // What the bank reported beyond the booking date (20261010090100,
  // 20261011135800). Optional like the other late-added columns.
  value_date?: string | null
  end_to_end_id?: string | null
  provider_transaction_id?: string | null
  // The archived raw bank response this row arrived in; document_id is the receipt.
  raw_document_id?: string | null

  // What Open Payments' daily enrichment adds (migration 20261013190000):
  // the counterparty's organisationsnummer (digits only), the amount and
  // currency a foreign card purchase was made in (exchange_rate then holds
  // the bank's rate on a SEK account), the account balance after the row,
  // and whether the bank has enriched the row (enriched_at: when it last
  // took an enriched version). Optional like the other late-added columns.
  counterparty_org_number?: string | null
  instructed_amount?: number | null
  instructed_currency?: string | null
  balance_after?: number | null
  is_enriched?: boolean | null
  enriched_at?: string | null

  // The buyer's two countries on a Stripe sale (migration 20261128093000),
  // ISO 3166-1 alpha-2: the billing address's and the card's, kept apart
  // because they can differ. Null on every other row.
  billing_country?: string | null
  card_country?: string | null

  // A row of a sale Stripe made as the seller to the end customer (Stripe
  // Managed Payments, migration 20261129163917): the sale, Stripe's fee, the
  // tax Stripe withheld and pays on itself, and a refund of the sale. False
  // on every other row. How such a row is booked is not decided by Accounted.
  stripe_managed_payments?: boolean

  // Notes
  notes: string | null

  created_at: string
  updated_at: string
}

// Bank File Import (tracking table for file-based imports)
// 'undone' = the batch's unbooked transactions were bulk-deleted via
// undo_bank_file_import; a re-import of the same file reuses the row
// (upsert on company_id + file_hash) and moves it back to 'processing'.
export type BankFileImportStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'undone'

// Customer
export interface Customer {
  id: string
  user_id: string
  company_id: string

  // Basic info
  name: string
  customer_type: CustomerType

  // User-assigned customer number (kundnummer) shown on invoices.
  // Free text, no uniqueness enforced in v1.
  customer_number: string | null

  // Contact
  contact_person: string | null
  email: string | null
  phone: string | null
  invoice_email_cc_addresses: string[] | null
  invoice_email_bcc_addresses: string[] | null

  // Address
  address_line1: string | null
  address_line2: string | null
  postal_code: string | null
  city: string | null
  /** State or province of a US or Canadian address ('WA'); printed "City, ST ZIP" (lib/invoices/postal-address.ts). */
  address_state?: string | null
  /** ISO 3166-1 alpha-2 ('SE', 'DE'). Rows from before 2026-09 that the backfill could not map may still hold a name. */
  country: string

  // Tax info
  org_number: string | null
  vat_number: string | null
  vat_number_validated: boolean
  vat_number_validated_at: string | null
  personal_number: string | null

  // Language for customer-facing invoice PDF and email
  language: 'sv' | 'en'

  // Payment
  default_payment_terms: number  // Days

  /**
   * Fakturareferens (crm#1200): copied into Er referens (your_reference) on a
   * new invoice to this customer when the caller states none
   * (lib/customers/invoice-reference.ts).
   */
  invoice_reference: string | null

  /**
   * Märkning (crm#1477): copied into invoices.invoice_marking (Peppol BT-13
   * OrderReference) on a new invoice to this customer when the caller states
   * none (lib/customers/invoice-marking.ts).
   */
  invoice_marking: string | null

  /**
   * Skickas som: the way this customer's invoices go out first (peppol,
   * kivra, billo, email), tried before company_settings.invoice_send_order
   * (lib/invoices/send-order.ts sendOrderForCustomer). Null = the company's
   * order. Optional in TS: a row read before the column's migration has it
   * absent.
   */
  invoice_send_way?: string | null

  /**
   * The customer's own Peppol ID, stored as `scheme:identifier`
   * (0088:7300010000001): an e-invoice is addressed to it instead of scheme
   * 0007 and the org number (lib/invoices/peppol-identifiers.ts
   * buyerPeppolParticipant). Null = the org number. Optional in TS: a row read
   * before the column's migration has it absent.
   */
  peppol_id?: string | null

  /**
   * Tjänster utomlands (ML 6 kap. 58-59 §§): the seller's statement that this
   * private customer lives outside the EU and buys services 6 kap. 59 § lists
   * that are not used in Sweden, so they are supplied abroad and invoiced at
   * 0 % without Swedish VAT (lib/vat/services-supplied-abroad.ts). Only an
   * individual can hold it. Required in TS, unlike the newer optional
   * columns: the invoice builder reads it to decide the VAT treatment, and a
   * narrow select that left it out should fail to compile rather than invoice
   * the customer with Swedish VAT. Every reader tests it with === true.
   */
  services_supplied_abroad: boolean

  // Notes
  notes: string | null

  /**
   * "Skicka aldrig till inkasso": the daily collections batch never proposes
   * this customer's invoices. Written only by PATCH
   * /api/customers/[id]/collections-exclusion while collections is offered.
   */
  collections_excluded?: boolean
  /** "Skicka aldrig påminnelser": the reminder sender skips this customer's invoices. */
  reminders_excluded?: boolean

  created_at: string
  updated_at: string
}

// Supplier
export interface Supplier {
  id: string
  user_id: string
  company_id: string

  name: string
  supplier_type: SupplierType

  email: string | null
  phone: string | null

  address_line1: string | null
  address_line2: string | null
  postal_code: string | null
  city: string | null
  /** ISO 3166-1 alpha-2 ('SE', 'DE'). Rows from before 2026-09 that the backfill could not map may still hold a name. */
  country: string

  org_number: string | null
  vat_number: string | null

  bankgiro: string | null
  plusgiro: string | null
  bank_account: string | null
  iban: string | null
  bic: string | null
  /** Name of the bank holding the account (beside iban and bic); a payment abroad names it. */
  bank_name: string | null
  clearing_number: string | null
  account_number: string | null

  default_expense_account: string | null
  default_payment_terms: number
  default_currency: string
  /**
   * The self-billing agreement with this supplier (ML 2023:200 17 kap 15 §
   * p.1): the reference a self-billing invoice prints. Null = no agreement,
   * so no self-billing invoice can be issued to it. Optional: narrow selects
   * and rows read before 20261022130000 do not carry it.
   */
  self_billing_agreement_ref?: string | null

  /**
   * The supplier debits its invoices from the company account itself
   * (autogiro, account debit): new invoices inherit it and stay out of
   * to-pay lists and payments (crm#1463). Optional: narrow selects.
   */
  auto_debit?: boolean

  /**
   * Dimension bag {sie_dim_no: code} its new supplier invoices take when
   * they name none (accounted#144). Optional: narrow selects and rows read
   * before 20261031203517 do not carry it.
   */
  default_dimensions?: Record<string, string>

  notes: string | null

  created_at: string
  updated_at: string
}

// Supplier payment batch (betalfil): an immutable snapshot of payment
// instructions handed to the bank as a file. Generating or downloading a
// batch books nothing; settlement stays in mark-paid / bank matching.
export type SupplierPaymentBatchFormat = 'pain001' | 'bg_lb'
export type SupplierPaymentBatchStatus = 'created' | 'cancelled'

export interface SupplierPaymentBatchDebtor {
  name: string
  org_number: string
  iban: string
  bic: string
  /** Absent on batches created before the Swedbank MIG fixes (2026-08-10). */
  bankgiro?: string | null
  /** Company town for Dbtr/PstlAdr; absent on pre-TownName-fix batches. */
  city?: string | null
  /**
   * Swedbank SignerID and Corporate Pay agreement id, present only on a
   * Swedbank debtor's batch. Absent on batches created before 2026-10-11,
   * which therefore regenerate in their original form.
   */
  swedbank_signer_id?: string | null
  swedbank_corporate_pay_id?: string | null
  /** Nordea's Signer ID, present only on a Nordea debtor's batch made since crm#1530. */
  nordea_signer_id?: string | null
  /** Nordea's CCM agreement id, present only on a Nordea debtor's batch made since 2026-11-02. */
  nordea_agreement_id?: string | null
}

export interface SupplierPaymentBatch {
  id: string
  company_id: string
  user_id: string
  format: SupplierPaymentBatchFormat
  status: SupplierPaymentBatchStatus
  currency: string
  total_amount: number
  item_count: number
  /** pain.001 MsgId, fixed at creation; re-downloads reuse it verbatim. */
  msg_id: string
  debtor_snapshot: SupplierPaymentBatchDebtor
  file_generated_at: string | null
  download_count: number
  cancelled_at: string | null
  cancelled_by: string | null
  created_at: string
  updated_at: string
}

export type SupplierPaymentBatchPayeeType = 'bankgiro' | 'plusgiro' | 'bank_account'
export type SupplierPaymentBatchReferenceType = 'ocr' | 'invoice_number'

export interface SupplierPaymentBatchItem {
  id: string
  batch_id: string
  company_id: string
  supplier_invoice_id: string
  amount: number
  payment_date: string
  payee_type: SupplierPaymentBatchPayeeType
  payee_bankgiro: string | null
  payee_plusgiro: string | null
  payee_clearing: string | null
  payee_account: string | null
  payee_name: string
  /** Supplier town at creation; feeds Cdtr/PstlAdr/TwnNm on IBAN-debited payments. */
  payee_city: string | null
  reference_type: SupplierPaymentBatchReferenceType
  reference: string
  created_at: string
}

// Kundorder (sales order): the non-ledger document between agreement and
// invoice. Never books. Four-state header machine; delivery and invoicing
// progress are derived per line (see SalesOrderItem.invoiced_qty).
export type SalesOrderStatus = 'draft' | 'confirmed' | 'completed' | 'cancelled'

/** Derived per-axis progress: none / partial / full. */
export type SalesOrderProgress = 'none' | 'partial' | 'full'

export interface SalesOrder {
  id: string
  company_id: string
  user_id: string
  customer_id: string | null
  /** OR-<n>, allocated at creation by generate_sales_order_number. */
  order_number: string | null
  status: SalesOrderStatus
  /** Proforma or quote (offert) the order was converted from, if any. */
  source_invoice_id: string | null
  order_date: string
  requested_delivery_date: string | null
  /** Latest registered delivery date across all lines (display only; invoices use per-line dates). */
  last_delivery_date: string | null
  /** Customer facts the lines were VAT-validated under; invoicing refuses when they changed. */
  customer_type_snapshot?: CustomerType | null
  customer_vat_validated_snapshot?: boolean | null
  /**
   * What the order states about its own VAT (#2906), carried from the offert
   * or proforma onto its invoices. Both null: the customer's card decides.
   * Null: saved before the column existed, so its document says (source_vat).
   * Read through lib/sales-orders/vat-statement.ts.
   */
  vat_statement?: import('@/lib/sales-orders/vat-statement').SalesOrderVatStatement | null
  currency: string
  subtotal: number
  vat_amount: number
  total: number
  your_reference: string | null
  our_reference: string | null
  /**
   * Märkning for the order's invoices: copied from the offert or proforma it
   * was converted from, or set on the order. Null leaves each invoice to the
   * customer card's (lib/customers/invoice-marking.ts).
   */
  invoice_marking: string | null
  /** The look of the order confirmation and of the order's invoices; null is the standard one. */
  invoice_design_id?: string | null
  notes: string | null
  default_dimensions: Record<string, string>
  confirmed_at: string | null
  /** When the order confirmation last went to the customer by email; null when it never has. */
  confirmation_sent_at?: string | null
  completed_at: string | null
  cancelled_at: string | null
  created_at: string
  updated_at: string

  // Embeds / derived (list + detail responses)
  customer?: Customer | null
  items?: SalesOrderItem[]
  source_vat?: Pick<Invoice, 'customer_id' | 'vat_treatment_override' | 'delivery_country'> | null
  delivery_progress?: SalesOrderProgress
  invoicing_progress?: SalesOrderProgress
}

export interface SalesOrderItem {
  id: string
  company_id: string
  sales_order_id: string
  sort_order: number
  line_type: 'product' | 'text'
  description: string
  quantity: number
  /** Stored: registered by the user via the deliver action. */
  delivered_qty: number
  /** Latest delivery date registered for this line (null until delivered). */
  last_delivery_date?: string | null
  unit: string
  unit_price: number
  discount_percent: number
  vat_rate: number
  /** NET of discount, order currency. */
  line_total: number
  article_id: string | null
  revenue_account: string | null
  dimensions: Record<string, string>
  created_at: string
  updated_at: string

  /** Derived from linked invoice_items on non-cancelled, non-credited invoices. */
  invoiced_qty?: number
  /** quantity - invoiced_qty (never negative). */
  remaining_qty?: number
}

export interface SalesOrderItemInput {
  id?: string
  line_type?: 'product' | 'text'
  description: string
  quantity: number
  unit: string
  unit_price: number
  discount_percent?: number | null
  vat_rate?: number
  article_id?: string | null
  revenue_account?: string | null
  dimensions?: Record<string, string>
}

// Article (artikelregister): reusable invoice-line preset. NON-INVENTORY:
// no stock fields and no inventory postings, by deliberate design.
export type ArticleType = 'vara' | 'tjanst'

export interface Article {
  id: string
  company_id: string
  user_id: string

  /** Auto-numbered per company (generate_article_number RPC); user-overridable. */
  article_number: string | null
  name: string
  /** English benämning for English-language invoices. */
  name_en: string | null
  type: ArticleType
  unit: string
  /** Always stored EXCLUDING VAT. */
  price_excl_vat: number
  /** Default line VAT rate as an integer percent: 25 | 12 | 6 | 0. */
  vat_rate: number
  /** Default price currency (ISO 4217 code from the currencies table);
   *  pre-fills the invoice currency when added. */
  currency: string
  /** Optional BAS class 1-3 posting account override. null = derive from VAT treatment. */
  revenue_account: string | null
  /** Margin/display only: never posted to the ledger. */
  cost_price: number | null
  ean: string | null
  /** ROT/RUT arbetstypskod (tjänst only); pre-fills the invoice line. */
  housework_type: string | null
  notes: string | null
  /** Soft-delete flag. Inactive articles are hidden from pickers but keep history. */
  active: boolean

  created_at: string
  updated_at: string
}

export interface CreateArticleInput {
  name: string
  type?: ArticleType
  unit?: string
  price_excl_vat: number
  vat_rate?: number
  currency?: string
  revenue_account?: string | null
  cost_price?: number | null
  ean?: string | null
  housework_type?: string | null
  name_en?: string | null
  notes?: string | null
  /** Optional manual article number; omit to auto-generate. */
  article_number?: string | null
}

// Supplier Invoice
export interface SupplierInvoice {
  id: string
  user_id: string
  company_id: string
  supplier_id: string

  arrival_number: number
  /**
   * The supplier's own number as printed on its invoice. NULL when the
   * document carries none (a förenklad faktura, a receipt, an autogiro notice,
   * or a provider import without one), never a stand-in and never a blank
   * string (supplier_invoices_number_not_blank). arrival_number still
   * identifies the invoice in the leverantörsreskontra.
   */
  supplier_invoice_number: string | null
  /**
   * Fortnox's own number for the invoice (löpnummer), kept when it was
   * imported from Fortnox. Vouchers imported from Fortnox cite it, and the
   * import recognises the invoice by it. NULL for every other invoice.
   */
  fortnox_number?: string | null

  invoice_date: string
  due_date: string
  received_date: string
  delivery_date: string | null

  status: SupplierInvoiceStatus
  /**
   * When the invoice was attested. The overdue cron collapses 'registered' and
   * 'approved' into 'overdue', so this is the only durable attest marker: use
   * it, not the status, to tell whether approval has happened.
   */
  approved_at: string | null

  currency: string
  exchange_rate: number | null
  exchange_rate_date: string | null

  subtotal: number
  subtotal_sek: number | null
  vat_amount: number
  vat_amount_sek: number | null
  total: number
  total_sek: number | null

  /** Per-invoice öresavrundning override (display-only). null = off. */
  ore_rounding: boolean | null

  vat_treatment: VatTreatment
  reverse_charge: boolean
  /**
   * Under reverse charge from an EU supplier: goods (eu_goods, basis
   * 4515-4517, ruta 20) or services (eu_services, 4535-4537, ruta 21). NULL
   * books services, as every invoice did before 20261019160000. Optional:
   * narrow selects do not carry it.
   */
  reverse_charge_kind?: SupplierInvoiceReverseChargeKind | null
  /**
   * The VAT registration in another country the purchase is reported under and
   * its kind there (migration 20261224014507). Null = the Swedish number. Goes
   * with vat_treatment 'foreign_registration' and never with reverse_charge.
   */
  vat_registration_id?: string | null
  registration_purchase?: import('@/lib/bookkeeping/registration-purchases').RegistrationPurchase | null

  payment_reference: string | null
  /**
   * The payee the invoice document states (scan, Peppol or typed), validated.
   * The supplier card holds the known default; a payment compares the two.
   * Null when the document stated none. Optional: rows read before
   * 20261010090000 and narrow selects do not carry them.
   */
  payee_bankgiro?: string | null
  payee_plusgiro?: string | null
  payee_iban?: string | null
  payee_bic?: string | null
  payee_clearing?: string | null
  payee_account?: string | null
  paid_at: string | null
  paid_amount: number
  remaining_amount: number

  is_credit_note: boolean
  credited_invoice_id: string | null

  registration_journal_entry_id: string | null
  payment_journal_entry_id: string | null

  transaction_id: string | null
  document_id: string | null

  // Owner paid out-of-pocket; AP step is bypassed and the expense is booked
  // directly against 2893 (AB) or 2018 (EF). Status is set to 'paid' at
  // creation and mark-paid is rejected by the existing status guard.
  paid_with_private_funds: boolean

  /**
   * A self-billing invoice we issued in the supplier's name (crm#1367,
   * ML 2023:200 17 kap 15 §). Its number is ours: self_billing_number is the
   * position in the company's series and supplier_invoice_number the
   * formatted number, both assigned on insert. The document is made by the
   * app from self_billing_snapshot. Optional: narrow selects and rows read
   * before 20261022130000 do not carry them.
   */
  is_self_billed?: boolean
  self_billing_number?: number | null
  self_billing_agreement_ref?: string | null
  self_billing_snapshot?: Record<string, unknown> | null

  /**
   * "Inlagd i banken" (#2220): the user entered this payment in the internet
   * bank by hand; money not yet gone. A mellanlage between attesterad and
   * betald, never a status. Cleared by a DB trigger when a payment lands.
   */
  bank_entered_at: string | null

  /**
   * "Dras automatiskt" (crm#1463): the supplier debits the invoice itself
   * (autogiro, account debit) on the due date, so there is nothing to pay;
   * settled when the debit is matched. Optional: narrow selects.
   */
  auto_debit?: boolean

  notes: string | null

  // Default dimensions bag ({sie_dim_no: code}, e.g. {"1":"KS01","6":"P001"})
  // applied to every generated journal line; item-level `dimensions` merge on
  // top of it for the expense lines (dimensions PR7). Stored as jsonb
  // DEFAULT '{}'. Optional in TS for pre-migration fixtures.
  default_dimensions?: Record<string, string>

  created_at: string
  updated_at: string

  // Relations (populated when fetched)
  supplier?: Supplier
  items?: SupplierInvoiceItem[]
  payments?: SupplierInvoicePayment[]
}

// Supplier Invoice Item
export interface SupplierInvoiceItem {
  id: string
  supplier_invoice_id: string

  sort_order: number
  description: string
  quantity: number
  unit: string
  unit_price: number
  line_total: number

  account_number: string
  vat_code: string | null
  vat_rate: number
  vat_amount: number
  // Self-assessed VAT rate for omvänd skattskyldighet (0.06/0.12/0.25), null
  // for non-RC lines. The supplier charges no VAT so vat_rate stays 0; this
  // rate drives the fiktiv-moms + basbelopp booking. See the booking engine.
  reverse_charge_rate: number | null
  // Begränsat avdrag under omvänd skattskyldighet: the share (0 to below 1)
  // of the row's fiktiv moms the company deducts on 2645/2647; the output
  // moms stays whole and the rest is cost on the row's account. Null (or
  // absent, pre-migration fixtures) deducts all of it. Only read on a
  // reverse-charge invoice (reverseChargeDeductionShareOf).
  reverse_charge_deduction_share?: number | null
  // On a purchase reported under a VAT registration in another country: the
  // account the row's deductible VAT is debited on, and the one the VAT the
  // company itself owes (reverse_charge_rate of line_total) is credited on.
  // Null on every other row.
  vat_account?: string | null
  self_assessed_vat_account?: string | null

  // Periodisering: when set, the registration entry debits
  // accrual_balance_account instead of account_number, and an
  // accrual_schedules row dissolves the net amount monthly over the period:
  // 17xx is a förutbetald kostnad, 29xx an upplupen kostnad (months before
  // the invoice month, each booked on its last day). VAT is never deferred.
  // Both dates set together or not at all.
  accrual_period_start?: string | null
  accrual_period_end?: string | null
  accrual_balance_account?: string | null

  // Per-item dimensions bag, merged over the invoice's default_dimensions on
  // the expense line this item books to (dimensions PR7). jsonb DEFAULT '{}'.
  dimensions?: Record<string, string>

  // Särskild löneskatt på pensionskostnader: when true the booking engine
  // injects a self-balancing 7533 D / 2514 K pair at 24.26 % of line_total
  // (lib/bookkeeping/slp-lines.ts). Only valid on 741x pension-premium
  // accounts. Optional in TS for pre-migration fixtures.
  apply_slp?: boolean

  created_at: string
}

// Supplier Invoice Payment (partial payments)
export interface SupplierInvoicePayment {
  id: string
  supplier_invoice_id: string

  payment_date: string
  amount: number
  currency: string
  exchange_rate: number | null
  exchange_rate_difference: number

  journal_entry_id: string | null
  transaction_id: string | null
  notes: string | null

  created_at: string

  /** Set by GET /api/supplier-invoices/[id] on a row that is a plain link to
   *  an existing verifikat, which "Koppla bort" can take back. */
  can_unlink_voucher?: boolean
}

// Invoice Payment (partial payments)
export interface InvoicePayment {
  id: string
  user_id: string
  company_id: string
  invoice_id: string

  payment_date: string
  amount: number
  currency: string
  exchange_rate: number | null
  exchange_rate_difference: number

  journal_entry_id: string | null
  transaction_id: string | null
  notes: string | null

  created_at: string
}

// Invoice
/** One of several buyers sharing an invoice's skattereduktion (invoices.deduction_buyers). */
export interface StoredDeductionBuyer {
  id: string
  name: string
  personnummer_encrypted: string
  personnummer_last4: string
  /** The buyer's part in basis points; null on every buyer when they share equally. */
  share_bp: number | null
}

export interface Invoice {
  id: string
  user_id: string
  company_id: string
  customer_id: string

  // Invoice number (auto-generated at first send; null while draft)
  invoice_number: string | null

  // Dates
  invoice_date: string
  due_date: string
  delivery_date: string | null

  // Status
  status: InvoiceStatus

  // Currency
  currency: Currency

  // Exchange rate (if non-SEK)
  exchange_rate: number | null
  exchange_rate_date: string | null

  // Amounts
  subtotal: number
  subtotal_sek: number | null

  vat_amount: number
  vat_amount_sek: number | null

  total: number
  total_sek: number | null

  /** Per-invoice öresavrundning override: the printed Att betala and the issue verifikat's 1510 and 3740. null = inherit company_settings.ore_rounding. */
  ore_rounding: boolean | null
  /**
   * The öresavrundning a credit note takes back from its original
   * (creditedOreRounding, migration 20261229060000), signed as its total:
   * -0,25 on the partial one that credits the last of 999,75 invoiced as
   * 1 000. The credit note of the whole of a paid invoice states what the
   * payment left on 3740, 0 included, when the payment settles it
   * (readPaidInvoiceOreRounding). Null on a partial one that takes none back,
   * on any other full credit note, and on every other document; at most one
   * credit note per invoice has it. getDisplayTotal prints it. Optional in TS
   * for pre-migration fixtures.
   */
  credited_ore_rounding?: number | null
  /**
   * What the previous system still had open on an imported credit note, a
   * positive amount in the invoice's currency (migration 20270101120900). The
   * row itself lands settled, so this says how the credit stood at the import
   * and enters no balance. Null when nothing was open or the source did not
   * say. Optional in TS for pre-migration fixtures.
   */
  credit_open_at_import?: number | null

  // VAT
  vat_treatment: VatTreatment
  vat_rate: number
  moms_ruta: string | null  // For Swedish VAT reporting (05, 39, 40, etc.)
  // Per-invoice treatment (#2906, migration 20260927223000): what the invoice
  // itself states about its supply, validated by resolveInvoiceVatRules. Null
  // = the customer decides. delivery_country is where the GOODS were
  // transported (ISO alpha-2); under an export / reverse_charge header it
  // books the goods accounts 3105 / 3108 instead of the services ones
  // 3305 / 3308. reverse_charge_domestic (crm#1007, migration
  // 20261005220322) is construction services, 3231 / ruta 41. Optional in TS
  // for pre-migration fixtures.
  vat_treatment_override?: import('@/lib/invoices/invoice-vat-override').InvoiceVatTreatmentOverride | null
  delivery_country?: string | null
  // The VAT registration in another country the invoice is made under and the
  // number it prints (migration 20261223194307). Null = the Swedish number.
  // The two above are then read from that country (registration-vat-rules.ts).
  vat_registration_id?: string | null
  seller_vat_number?: string | null
  // Räntefaktura (migration 20261127160500). On an invoice paid late: the
  // räntefaktura that charges its dröjsmålsränta, set once (null = not
  // charged). On the räntefaktura itself: true, so it earns no dröjsmålsränta
  // and prints no late-payment terms. Optional in TS for pre-migration
  // fixtures.
  late_interest_invoice_id?: string | null
  is_late_interest_invoice?: boolean

  // Reference
  your_reference: string | null
  our_reference: string | null
  // Fakturamärkning: buyer-required marking (cost center, project, PO label),
  // separate from your_reference (Er referens = contact person). Printed on
  // the PDF and mapped to Peppol BT-13 OrderReference. Optional in
  // TS for pre-migration fixtures.
  invoice_marking?: string | null
  // Leveransadress (crm#1547, migration 20261031109700): where the goods go
  // when not to the invoice address. Printed on the PDF, Peppol BG-13;
  // informational (VAT follows delivery_country). Optional in TS for
  // pre-migration rows.
  delivery_address?: import('@/lib/invoices/delivery-address').InvoiceDeliveryAddress | null

  // Optional online payment link (pasted by the user, e.g. a Stripe Payment
  // Link). Rendered as a "Betala online" button in the invoice email and as a
  // QR code + link on the PDF. Never copied to derived documents (credit
  // notes, conversions, recurring invoices). Optional in TS for pre-migration
  // fixtures.
  payment_link_url?: string | null
  // Stripe Payment Link id (plink_...) when the link above was auto-created by
  // the Stripe extension; NULL for manually pasted links. Deterministic
  // matching key for checkout.session.completed events and the handle used to
  // deactivate the link on credit/paid.
  stripe_payment_link_id?: string | null
  // Per-invoice opt-out for automatic payment link creation on send.
  payment_link_auto?: boolean
  // Per-invoice payee (migration 20260904011000): the bank account this
  // invoice asks the customer to pay to (null = the per-currency default),
  // and its payee fields frozen when chosen and refreshed at issue. Issued
  // invoices print from payment_details; the resolver falls back to the
  // company default when it is null.
  payment_cash_account_id?: string | null
  payment_details?: InvoicePaymentAccount | null
  // Per-invoice QR code choice (migration 20261004004343); null inherits
  // company_settings.invoice_qr_mode. Optional in TS for pre-migration fixtures.
  qr_mode?: InvoiceQrMode | null
  // The look the document prints in (invoice_designs); null is the standard
  // one in company_settings.
  invoice_design_id?: string | null
  // The email subject and message written for this document on the editor's
  // Mejl tab (lib/invoices/invoice-email-text.ts); null uses the company's
  // text. Never copied to derived documents.
  email_subject?: string | null
  email_body?: string | null

  // Notes
  notes: string | null

  // Reverse charge text (auto-added for EU B2B)
  reverse_charge_text: string | null

  // Credit note reference
  credited_invoice_id: string | null
  // On a cancelled credit note: when its credit was undone (Ångra
  // kreditering, lib/invoices/uncredit-invoice.ts, migration
  // 20261127170000). Optional in TS for pre-migration fixtures.
  credit_undone_at?: string | null

  // Autogiro: the payer number the invoice is debited on. Follows the
  // customer's active mandate while a draft and freezes at issue (migration
  // 20261025084700_autogiro.sql); null = paid by the customer, never debited.
  autogiro_payer_number?: string | null

  // Document type (invoice, proforma, delivery_note, quote)
  document_type: InvoiceDocumentType

  // Conversion tracking (proforma / quote -> invoice)
  converted_from_id: string | null

  // Quotes (offert) only. valid_until is the authoritative expiry date
  // (due_date mirrors it because the column is NOT NULL); quote_status is
  // NULL on every other document type. Optional in TS for pre-migration
  // fixtures.
  valid_until?: string | null
  quote_status?: QuoteStatus | null
  quote_decided_at?: string | null

  // Kundorder this invoice was created from (sales_orders.id). Header-level
  // provenance only; the per-line link is invoice_items.sales_order_item_id.
  sales_order_id?: string | null

  // Self-billing received (mottagen självfaktura, ML 17 kap 15§). When
  // `is_self_billed` is true the customer issued the invoice on our behalf;
  // for us it is a sale. The counterparty's number lives in
  // `external_invoice_number` and our own `invoice_number` stays null so we
  // never consume our löpnummerserie (BFL 5 kap 6§).
  is_self_billed?: boolean
  external_invoice_number?: string | null
  self_billing_agreement_ref?: string | null
  received_date?: string | null

  // Verifikation produced when the invoice was booked (registration entry).
  // Lets the payment flow detect an already-booked sale and clear 1510 rather
  // than re-recognising revenue.
  journal_entry_id?: string | null

  // Payment tracking
  paid_at: string | null
  paid_amount: number | null
  remaining_amount: number

  // ROT/RUT-avdrag claim info. `deduction_total` is the sum of the per-item
  // deduction_amount and equals the 1513 debit on the verifikation. The
  // personnummer is stored only as AES-256-GCM ciphertext + the last four
  // digits (PII isolation). All three fields are null/0 on invoices with
  // no ROT/RUT lines. Optional in TypeScript to keep legacy fixtures
  // (pre-migration) valid: treat undefined the same as 0/null.
  deduction_total?: number
  deduction_personnummer_encrypted?: string | null
  deduction_personnummer_last4?: string | null
  // Two or more buyers who share the deduction, each with their own part; the
  // two columns above are then null (lib/invoices/deduction-buyers-stored.ts).
  // Null for one buyer, absent on a row read before the column existed.
  deduction_buyers?: StoredDeductionBuyer[] | null
  // The ROT or RUT somebody stated for the invoice; `deduction_total` is then
  // the same amount. Null when the deduction is what the lines give, absent on
  // a row read before the column existed.
  deduction_own_amount?: number | null
  // The part of `deduction_total` Skatteverket refused and that was moved
  // back onto the customer by a rot_rut_reclaim voucher (debit 1510 / credit
  // 1513). The document keeps its printed deduction; the customer share is
  // total - deduction_total + deduction_reclaimed_total (customer-share.ts).
  // NOT NULL DEFAULT 0 in the schema; optional here for legacy fixtures.
  deduction_reclaimed_total?: number

  // Default dimensions bag ({sie_dim_no: code}) applied to every journal line
  // generated from this invoice (issuance, payment, credit); item-level
  // `dimensions` merge on top for the revenue lines (dimensions PR7).
  // jsonb DEFAULT '{}'. Optional in TS for pre-migration fixtures.
  default_dimensions?: Record<string, string>

  created_at: string
  updated_at: string

  // Relations (populated when fetched)
  customer?: Customer
  items?: InvoiceItem[]
  payments?: InvoicePayment[]
}

/** An invoice, or a document laid out like one, as the PDF and the email read it. */
export type PrintedInvoice = Omit<Invoice, 'document_type'> & { document_type: PrintedDocumentType }

/**
 * email: sent from Accounted. manual: marked sent, delivered elsewhere.
 * import: the invoice's own PDF from the previous system (Fortnox), archived
 * when the invoice was migrated; no recipients or message.
 */
export type InvoiceDeliveryChannel = 'email' | 'manual' | 'import'
export type InvoiceDeliveryStatus = 'preparing' | 'pending' | 'sent' | 'failed' | 'marked_sent'

/**
 * Delivery outcome reported by the email provider after the send itself
 * succeeded. The delivery keeps an aggregate outcome and, when the provider
 * identifies affected recipients, outcomes keyed by stable To/CC positions.
 * `null` means no report has arrived yet.
 */
export type InvoiceDeliveryProviderStatus =
  | 'delayed'
  | 'delivered'
  | 'complained'
  | 'bounced'
  | 'failed'
  | 'suppressed'

export interface InvoiceDeliveryRecipientStatus {
  status: InvoiceDeliveryProviderStatus
  status_at: string
}

/**
 * PII-free recipient references. `to:1` is the first immutable To address and
 * `cc:1` the first immutable CC address. BCC recipients are never exposed.
 */
export type InvoiceDeliveryRecipientStatuses = Partial<Record<
  `to:${number}` | `cc:${number}`,
  InvoiceDeliveryRecipientStatus
>>

export interface InvoiceDelivery {
  id: string
  company_id: string
  user_id: string | null
  invoice_id: string
  channel: InvoiceDeliveryChannel
  status: InvoiceDeliveryStatus
  to_addresses: string[]
  cc_addresses: string[]
  bcc_addresses: string[]
  reply_to: string | null
  from_name: string | null
  subject: string | null
  body_text: string | null
  body_html: string | null
  provider: string | null
  provider_message_id: string | null
  provider_status: InvoiceDeliveryProviderStatus | null
  provider_status_at: string | null
  provider_status_detail: string | null
  provider_recipient_statuses: InvoiceDeliveryRecipientStatuses
  error_code: string | null
  document_attachment_id: string | null
  attachment_filename: string | null
  attachment_content_type: string | null
  attachment_sha256: string | null
  sent_at: string | null
  failed_at: string | null
  retention_expires_at: string
  pii_redacted_at: string | null
  created_at: string
  updated_at: string
}

/**
 * The skattereduktion an invoice line can carry (invoice_items.deduction_type,
 * rot_rut_payout_requests.deduction_type). ROT and RUT are the two husavdrag
 * Skatteverket handles in "Rot och rut: företag"; gron_teknik is the separate
 * skattereduktion för grön teknik (e-tjänst "Grön teknik: företag"). The
 * rot_rut_* table, route and column names are kept for wire stability.
 * Runtime list, labels and rates: lib/bookkeeping/rot-rut-rules.ts.
 */
export type DeductionType = 'rot' | 'rut' | 'gron_teknik'

// Invoice Item
export interface InvoiceItem {
  id: string
  invoice_id: string

  // Order
  sort_order: number

  // Line kind. 'product' is a normal billable line; 'text' is a free-text or
  // blank spacer row that carries only a description: no amounts, excluded from
  // totals and bookkeeping. Optional in TS for legacy rows (defaults to
  // 'product' in Postgres).
  line_type?: 'product' | 'text'

  // Description
  description: string

  // Quantity
  quantity: number
  unit: string  // 'st', 'tim', 'dag', etc.

  // Price
  unit_price: number

  // Percentage discount on the line (0-100). line_total and vat_amount are
  // stored NET of this discount (lib/bookkeeping/invoice-line-amounts.ts). Optional in
  // TS for pre-migration fixtures; treat undefined the same as 0.
  discount_percent?: number

  // The row prints its description and amount only, without quantity, unit
  // and unit price (a fixed price). Accepted at quantity 1 without a
  // discount (lib/invoices/amount-only-line.ts). Optional in TS for rows
  // read before the column existed; treat undefined as false.
  amount_only?: boolean

  // Calculated (net of discount_percent)
  line_total: number

  // Per-line VAT
  vat_rate: number
  vat_amount: number

  // Article linkage. `article_id` is a soft back-reference to the source
  // article (for the "Affärshändelser" history view); `revenue_account` is the
  // BAS class 1-3 posting account frozen-copied from the article at line-create time.
  // null `revenue_account` preserves the legacy "derive from VAT treatment"
  // booking in generatePerRateLines().
  article_id?: string | null
  revenue_account?: string | null
  /** The account the line's local VAT is booked on, on an invoice made under a
   *  VAT registration in another country; null on every other line. */
  vat_account?: string | null
  /** The article's number, frozen-copied at line-create time like revenue_account
   *  (crm#1084). Printed when company_settings.invoice_show_article_number is on;
   *  null on free-text rows and on lines written before the column existed. */
  article_number?: string | null

  // Kundorder line this invoice line was created from. The order line's
  // invoiced quantity is DERIVED from these links (never stored), so an
  // edit that drops the link would free the quantity for double invoicing:
  // every write path round-trips it.
  sales_order_item_id?: string | null

  // On a partial kreditfaktura: the original's row this row credits. What a
  // row has left to credit is DERIVED from these links (never stored): its
  // quantity less the rows of active credit notes that point at it
  // (lib/invoices/partial-credit.ts). Null on every other row.
  credited_item_id?: string | null

  // Periodisering: when set, the revenue entry credits
  // accrual_balance_account instead of the line's revenue account, and an
  // accrual_schedules row dissolves the net amount monthly over the period:
  // 29xx is a förutbetald intäkt, 17xx an upplupen intäkt (months before the
  // invoice month, each booked on its last day). Output VAT is never
  // deferred. Both dates set together or not at all. Not combinable with
  // ROT/RUT or text lines.
  accrual_period_start?: string | null
  accrual_period_end?: string | null
  accrual_balance_account?: string | null

  // Skattereduktion (ROT/RUT-avdrag, or grön teknik). When `deduction_type`
  // is set, the system computes `deduction_amount` from the rules in
  // lib/bookkeeping/rot-rut-rules.ts and posts the receivable to BAS 1513
  // (Skatteverket). The whole flagged line is the base: ROT/RUT flag labour
  // lines only, grön teknik flags labour and material lines.
  //
  // All fields are optional in TypeScript even though Postgres has
  // defaults: legacy rows pulled before the schema change carry
  // `undefined` in JS land, and many existing test fixtures predate the
  // ROT/RUT migration. Treat undefined the same as null/0 throughout.
  deduction_type?: DeductionType | null
  deduction_amount?: number
  labor_hours?: number | null
  /**
   * Skatteverket arbetstypskod (e.g. 'BYGG', 'STAD', 'INSTALLATION_SOLCELLER').
   * See ROT_WORK_TYPES / RUT_WORK_TYPES / GRON_TEKNIK_WORK_TYPES. For grön
   * teknik it also decides the rate (15 or 50 %).
   */
  work_type?: string | null
  /** Fastighetsbeteckning. Required for ROT and grön teknik, optional for RUT. */
  housing_designation?: string | null
  /** Lägenhetsnummer. Optional, used for ROT in flerbostadshus. */
  apartment_number?: string | null
  /** Bostadsrättsföreningens orgnr. ROT i bostadsrätt reports lägenhetsnummer
   *  + BRF orgnr instead of fastighetsbeteckning (Begaran.xsd: BrfOrgNr). */
  brf_org_number?: string | null

  // Per-item dimensions bag, merged over the invoice's default_dimensions on
  // the revenue line this item books to (dimensions PR7). jsonb DEFAULT '{}'.
  dimensions?: Record<string, string>

  created_at: string
}

// Rot/rut payout request (begäran om utbetalning, Skatteverkets husavdragstjänst).
// One row per generated HUS XML file; items link the invoices whose 1513
// receivable the file requests. See lib/invoices/rot-rut-file.ts.
export type RotRutPayoutRequestStatus =
  | 'generated'
  | 'submitted'
  | 'paid'
  | 'partially_paid'
  | 'rejected'
  | 'cancelled'

// Recurring Invoice Schedule (template + monthly cadence)
export type RecurringInvoiceScheduleStatus = 'active' | 'paused'

export interface RecurringInvoiceSchedule {
  id: string
  company_id: string
  user_id: string
  customer_id: string

  name: string

  // Day-of-month anchor, 1-31. Clamped to last day of month in shorter
  // months (handled by computeNextRunDate).
  day_of_month: number
  // Months between runs: 1 = monthly, 3 = quarterly, 6 = half-yearly,
  // 12 = yearly. next_run_date is the month anchor the interval advances from.
  interval_months: number
  // Whole hour (0-23) in Europe/Stockholm time at which the schedule sends.
  // The hourly cron only fires schedules matching the current Stockholm hour.
  send_hour: number
  payment_terms_days: number

  currency: Currency
  your_reference: string | null
  our_reference: string | null
  // May use {månad}, {år}, {periodstart} ... (lib/invoices/recurring-placeholders.ts),
  // substituted when the invoice is spawned.
  notes: string | null
  // First day of the billing period the next generated invoice covers;
  // advanced by interval_months after every run. null = no period.
  period_start?: string | null

  // Dimension bag {sie_dim_no: code} copied onto every generated invoice's
  // default_dimensions at spawn time.
  default_dimensions?: Record<string, string>
  // The look the generated invoices print in; null is the standard one.
  invoice_design_id?: string | null

  auto_send: boolean
  status: RecurringInvoiceScheduleStatus

  next_run_date: string
  // Last day a run may create an invoice (inclusive); the run after it
  // creates nothing and pauses the schedule. null = no end.
  end_date?: string | null
  last_run_at: string | null
  last_invoice_id: string | null
  last_run_warning: string | null
  generated_count: number

  created_at: string
  updated_at: string

  // Relations
  customer?: Customer
  items?: RecurringInvoiceScheduleItem[]
  // The lines waiting for the next invoice only, as the app's routes answer
  // them beside `items`, the template (withTemplateItems).
  one_off_items?: RecurringInvoiceScheduleItem[]
}

export interface RecurringInvoiceScheduleItem {
  id: string
  schedule_id: string
  sort_order: number
  // 'text' = free-text/blank row copied onto the invoice as a text row
  // (description only, no amounts). Rows from before the column default to
  // 'product'.
  line_type?: 'product' | 'text'
  description: string
  quantity: number
  unit: string
  unit_price: number
  // null = inherit customer's default VAT rate at spawn time (the linked
  // article's rate when the customer may carry it)
  vat_rate: number | null
  // Per-item bag copied onto the generated invoice_items.dimensions; merges
  // over the schedule default on that item's revenue line.
  dimensions?: Record<string, string>
  // Article the line was picked from; the spawn copies it (with the article's
  // number and revenue account) onto the generated invoice line. Undefined
  // until migration 20261101003800 has run.
  article_id?: string | null
  // Every generated invoice periodiserar this line to the billing period it
  // covers (the schedule's period_start); lib/invoices/recurring-accrual.ts.
  accrue_to_period?: boolean
  // A line for the schedule's next invoice only, and the invoice that billed
  // it (null: it waits for one). Read through splitScheduleLines. Undefined
  // until migration 20261211010217 has run.
  one_off?: boolean
  one_off_invoice_id?: string | null
  created_at: string
}

// Form types for creating/updating

export interface CreateCustomerInput {
  name: string
  customer_type: CustomerType
  customer_number?: string | null
  contact_person?: string | null
  email?: string
  phone?: string
  invoice_email_cc_addresses?: string[] | null
  invoice_email_bcc_addresses?: string[] | null
  address_line1?: string
  address_line2?: string
  postal_code?: string
  city?: string
  address_state?: string
  country?: string
  org_number?: string
  vat_number?: string
  personal_number?: string | null
  language?: 'sv' | 'en'
  default_payment_terms?: number
  invoice_reference?: string | null
  invoice_marking?: string | null
  /** Skickas som; null follows the company's send order. */
  invoice_send_way?: string | null
  /** The customer's own Peppol ID (scheme:identifier); null addresses e-invoices to the org number. */
  peppol_id?: string | null
  /** Tjänster utomlands (ML 6 kap. 58-59 §§): only for an individual living outside the EU. */
  services_supplied_abroad?: boolean
  notes?: string
}

export interface CreateSupplierInput {
  name: string
  supplier_type: SupplierType
  email?: string
  phone?: string
  address_line1?: string
  address_line2?: string
  postal_code?: string
  city?: string
  country?: string
  org_number?: string
  vat_number?: string
  bankgiro?: string
  plusgiro?: string
  bank_account?: string
  iban?: string
  bic?: string
  bank_name?: string
  clearing_number?: string
  account_number?: string
  default_expense_account?: string
  default_payment_terms?: number
  default_currency?: string
  /** The self-billing agreement with the supplier (crm#1367); empty clears it. */
  self_billing_agreement_ref?: string | null
  /** The supplier debits its invoices itself (crm#1463). */
  auto_debit?: boolean
  /** Tags its new supplier invoices take when they name none (accounted#144); {} clears. */
  default_dimensions?: Record<string, string>
  notes?: string
}

export interface CreateTransactionInput {
  date: string
  description: string
  amount: number
  currency: Currency
  category?: TransactionCategory
  is_business?: boolean
  notes?: string
}

// API Response types
export interface ApiResponse<T> {
  data?: T
  error?: string
}

export interface ArchiveEstimate {
  total_bytes: number
  document_bytes: number
  document_count: number
}

// VAT validation response
export interface VatValidationResult {
  valid: boolean
  name?: string
  address?: string
  country_code?: string
  vat_number?: string
  error?: string
  /** VIES gave no verdict (member state down or throttled): not "invalid". */
  unavailable?: boolean
}

// Exchange rate response. `currency` is any code Riksbanken has a series for
// (RIKSBANKEN_CURRENCIES), which is wider than the bookable Currency set: a
// bank row can arrive in a currency the app cannot invoice in.
export interface ExchangeRate {
  currency: string
  rate: number
  date: string
  /**
   * An earlier day's rate standing in for the day asked for: that day's own is
   * not published yet, or could not be read. Absent on the day's rate, also
   * when that is the last bank day's before a weekend or a holiday
   * (lib/currency/riksbanken.ts). A closing rate is never one of these.
   */
  provisional?: true
}

// ============================================================
// BAS Kontoplan & Bookkeeping Types
// ============================================================

// Risk levels for mapping rules
export type RiskLevel = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'VERY_HIGH'

// Account types
export type AccountType = 'asset' | 'equity' | 'liability' | 'revenue' | 'expense' | 'untaxed_reserves'
export type NormalBalance = 'debit' | 'credit'
export type PlanType = 'k1' | 'full_bas'

// Journal entry source
export type JournalEntrySourceType =
  | 'manual'
  | 'bank_transaction'
  | 'invoice_created'
  | 'invoice_paid'
  | 'invoice_cash_payment'
  | 'credit_note'
  | 'salary_payment'
  | 'opening_balance'
  | 'year_end'
  | 'storno'
  | 'correction'
  | 'import'
  | 'system'
  // A verifikat booked from a Skatteverket skattekonto row.
  | 'tax_account'
  | 'inbox_item'
  | 'supplier_invoice_registered'
  | 'supplier_invoice_paid'
  | 'supplier_invoice_cash_payment'
  | 'supplier_invoice_privately_paid'
  | 'supplier_credit_note'
  | 'currency_revaluation'
  | 'reminder_fee'
  | 'accrual'
  | 'result_appropriation'
  | 'rot_rut_payout'
  | 'vat_settlement'
  | 'stripe_payout'
  | 'webshop_order'
  | 'expense_claim'
  | 'expense_payout'
  // Skatteverket refused (part of) a ROT/RUT begäran: the refused share moves
  // from 1513 back onto the customer (debit 1510 / credit 1513) and the
  // invoice reopens for that amount. lib/invoices/rot-rut-reclaim.ts.
  | 'rot_rut_reclaim'
  // One point-of-sale business day booked as its daily takings voucher
  // (gemensam verifikation, BFL 5 kap 6 §). lib/pos-sales/book-day.ts.
  | 'pos_daily_sales'
  // A collections provider's payout: the payout account against the clearing
  // account the collected payments were booked to, plus the provider's
  // deductions. lib/collections/settlements.ts.
  | 'collection_settlement'
  // Kundförlust: befarad reserve (6352/1519) and its release, konstaterad
  // write-off (6351 + 26xx / 1510) and a recovery (3950 + 26xx).
  // lib/customer-loss.
  | 'customer_loss'
  // Kvittning: a customer invoice settled against a supplier invoice of the
  // same counterparty (Dr 244x / Cr 151x, VAT untouched).
  // lib/invoices/counterparty-setoff.
  | 'counterparty_setoff'
  // A migrated invoice's household deduction moved from 1510 onto 1513
  // (debit 1513 / credit 1510), the claim on Skatteverket an invoice issued
  // here books on day one. lib/invoices/migrated-deduction-apply.ts.
  | 'rot_rut_reclassification'
  // One expense from a company card or spend platform (a card purchase, a
  // fee, a refund, an utlägg or its reimbursement). Its receipts are linked
  // once the verifikat is booked; one left without a receipt shows as
  // missing underlag. lib/spend/book-item.ts.
  | 'spend_item'

// Journal entry status
export type JournalEntryStatus = 'draft' | 'posted' | 'reversed' | 'cancelled'

// Mapping rule type
export type MappingRuleType =
  | 'mcc_code'
  | 'merchant_name'
  | 'description_pattern'
  | 'amount_threshold'
  | 'combined'

// BAS Account
export interface BASAccount {
  id: string
  user_id: string
  company_id: string
  account_number: string
  account_name: string
  account_class: number
  account_group: string
  account_type: AccountType
  normal_balance: NormalBalance
  plan_type: PlanType
  is_active: boolean
  is_system_account: boolean
  default_vat_code: string | null
  // Per-account default VAT rate for booking lines (0/0.06/0.12/0.25).
  // null = no default (line keeps its own rate). Öresavrundning (3740) = 0.
  default_vat_rate: number | null
  default_vat_treatment: import('@/lib/vat/account-vat-treatment').AccountVatTreatment | null
  // Momsruta override for 26xx VAT accounts; null = BAS mapping by number.
  vat_box: import('@/lib/vat/account-vat-box').AccountVatBox | null
  // OSS (unionsordningen): the other EU country the account is for, and that
  // country's VAT rate in percent on a sales account (lib/vat/oss-accounts.ts).
  // Optional: only the reads that need them select them.
  oss_country?: string | null
  oss_vat_rate?: number | null
  description: string | null
  sru_code: string | null
  k2_excluded: boolean
  sort_order: number
  created_at: string
  updated_at: string
}

// Fiscal Period (Räkenskapsår)
export interface FiscalPeriod {
  id: string
  user_id: string
  company_id: string
  name: string
  period_start: string
  period_end: string
  is_closed: boolean
  closed_at: string | null
  // Closed via "klarmarkera": the bokslut was done in a previous bookkeeping
  // system, so the period is closed here without a closing entry of its own.
  // Optional: rows predate the column on some cached readers.
  closed_externally?: boolean
  locked_at: string | null
  // The SIE import (sie_imports.id) whose run, or undo, holds this year until
  // it is completed, undone or failed. The year cannot be locked or closed
  // meanwhile (guard_sie_period_hold). Optional: not every reader selects it.
  import_hold?: string | null
  retention_expires_at: string | null
  opening_balances_set: boolean
  closing_entry_id: string | null
  opening_balance_entry_id: string | null
  opening_balance_review_import_id?: string | null
  opening_balance_review_token?: string | null
  opening_balance_review_entry_id?: string | null
  opening_balance_review_reason?: 'import' | 'undo' | null
  previous_period_id: string | null
  tax_depreciation_method?: 'rakenskapsenlig' | 'restvarde' | null
  tax_depreciation_rule?: 'huvudregel_30' | 'kompletteringsregel_20' | null
  tax_depreciation_opening_value?: number | null
  tax_depreciation_base?: number | null
  tax_depreciation_deduction?: number | null
  tax_depreciation_closing_value?: number | null
  tax_depreciation_calculation?: Record<string, unknown> | null
  created_at: string
  updated_at: string
}

// Journal Entry (Verifikation)
export interface JournalEntry {
  id: string
  user_id: string
  company_id: string
  fiscal_period_id: string
  voucher_number: number
  voucher_series: string
  entry_date: string
  description: string
  source_type: JournalEntrySourceType
  source_id: string | null
  status: JournalEntryStatus
  committed_at: string | null
  reversed_by_id: string | null
  reverses_id: string | null
  correction_of_id: string | null
  attachment_urls: string[] | null
  notes: string | null
  commit_method: string | null
  // WHO relayed the commit; complements commit_method = HOW. Stamped at
  // commit time since migration 20260619120000. actor_type is NULL or one of
  // 'user' | 'api_key' | 'mcp_oauth' | 'cron' | 'system' | 'agent_chat' |
  // 'service_account'
  // (the DB CHECK is the authority); actor_label is a credential snapshot
  // (e.g. the API key name).
  committed_actor_type: string | null
  committed_actor_label: string | null
  // The person who posted it (auth.uid(), or user_id for a trusted backend
  // caller; migration 20260929220100). NULL on drafts and older entries.
  committed_by?: string | null
  rubric_version: string | null
  source_voucher_series: string | null
  source_voucher_number: number | null
  created_at: string
  updated_at: string
  // Relations
  lines?: JournalEntryLine[]
  // Set by list_fiscal_period_entries_with_related when the entry was
  // returned as a follow-up from a different fiscal period than the one
  // being viewed. Absent from plain PostgREST responses.
  out_of_period?: boolean
}

// Journal Entry Line
export interface JournalEntryLine {
  id: string
  journal_entry_id: string
  account_number: string
  account_id: string | null
  debit_amount: number
  credit_amount: number
  currency: string
  amount_in_currency: number | null
  exchange_rate: number | null
  line_description: string | null
  tax_code: string | null
  // SIE dimension map {sie_dim_no: object_code}, e.g. {"1":"KS01","6":"P001"}.
  // Source of truth; cost_center/project mirror keys '1'/'6'. Optional so
  // pre-migration fixtures and partial selects stay type-valid.
  dimensions?: Record<string, string>
  cost_center: string | null
  project: string | null
  sort_order: number
  created_at: string
}

// ── Periodisering (accrual schedules) ─────────────────────────
// One schedule per deferred invoice line: the net amount sits on a 17xx/29xx
// interim account and dissolves to the P&L account via monthly 'accrual'
// entries. See lib/bookkeeping/accruals/.

export type AccrualDirection = 'expense' | 'revenue'
export type AccrualScheduleStatus = 'active' | 'completed' | 'cancelled'
export type AccrualScheduleSourceKind = 'invoice' | 'manual'
export type AccrualInstallmentStatus = 'pending' | 'posted' | 'cancelled'

// What "Ändra periodisering" answers: the months not yet posted, now and
// after the re-plan (replanRemainingInstallments).
export interface AccrualReplanMonth {
  period_month: string
  amount: number
  /** The day the month books on: its release date, never before the posting floor or the lock date. */
  booking_date: string
}

export interface AccrualReplanResult {
  accrual_schedule_id: string
  period_start: string
  period_end_before: string
  period_end_after: string
  release_day_before: number | null
  release_day_after: number | null
  description_before: string | null
  description_after: string | null
  /** Total minus the posted months: what the months not yet posted share. */
  remaining_amount: number
  before: AccrualReplanMonth[]
  after: AccrualReplanMonth[]
  /** Months booked right after the re-plan because their day has come (commit only). */
  posted_now?: number
}

export interface AccrualSchedule {
  id: string
  user_id: string
  company_id: string
  direction: AccrualDirection
  source_kind?: AccrualScheduleSourceKind
  supplier_invoice_id: string | null
  supplier_invoice_item_id: string | null
  invoice_id: string | null
  invoice_item_id: string | null
  // Interim balance account (17xx förutbetald or 29xx upplupen for expense,
  // 29xx förutbetald or 17xx upplupen for revenue) and the P&L account each
  // installment dissolves to. Strings, like all accounts.
  balance_account: string
  target_account: string
  // Net SEK amount as booked (ex VAT). Always equals the sum of installments.
  total_amount: number
  period_start: string
  period_end: string
  months: number
  origin_journal_entry_id: string | null
  // Dissolution entries are never dated before this (= origin entry date).
  posting_floor_date: string
  // Day of the month each deferral month dissolves on (1-31, clamped to the
  // month's last day); null = the first of the month. Never set on an
  // upplupen kostnad, which books on each month's last day. Optional in TS
  // for pre-migration fixtures.
  release_day?: number | null
  status: AccrualScheduleStatus
  description: string | null
  // Dimensions bag ({sie_dim_no: object_code}) copied from the origin line
  // (invoice default_dimensions merged with the item bag); carried onto both
  // dissolution lines. jsonb DEFAULT '{}'. Optional in TS for pre-migration
  // fixtures.
  dimensions?: Record<string, string>
  created_at: string
  updated_at: string
  // Relations
  installments?: AccrualScheduleInstallment[]
}

export interface AccrualScheduleInstallment {
  id: string
  user_id: string
  company_id: string
  schedule_id: string
  // First day of the calendar month the installment belongs to.
  period_month: string
  amount: number
  status: AccrualInstallmentStatus
  journal_entry_id: string | null
  posted_at: string | null
  last_error: string | null
  created_at: string
  updated_at: string
}

// Mapping Rule
export interface MappingRule {
  id: string
  user_id: string | null
  company_id: string | null
  rule_name: string
  rule_type: MappingRuleType
  priority: number
  // Matching
  mcc_codes: number[] | null
  merchant_pattern: string | null
  description_pattern: string | null
  amount_min: number | null
  amount_max: number | null
  // Targets
  debit_account: string | null
  credit_account: string | null
  vat_treatment: string | null
  vat_debit_account: string | null
  vat_credit_account: string | null
  // Risk
  risk_level: RiskLevel
  default_private: boolean
  requires_review: boolean
  confidence_score: number
  // Capitalization
  capitalization_threshold: number | null
  capitalized_debit_account: string | null
  // Source tracking
  source: 'auto' | 'user_description' | 'system'
  user_description: string | null
  template_id: string | null
  // Meta
  is_active: boolean
  created_at: string
  updated_at: string
}

// Mapping engine result
export interface MappingResult {
  rule: MappingRule | null
  template_id?: string
  debit_account: string
  credit_account: string
  risk_level: RiskLevel
  confidence: number
  requires_review: boolean
  default_private: boolean
  vat_lines: VatJournalLine[]
  all_lines_complete?: boolean  // when true, vat_lines contains ALL non-settlement lines
  description: string
  // Set when a matched counterparty template's learned direction contradicts
  // the transaction sign (e.g. an incoming refund matching an expense-learned
  // template). The result is mirrored and review-gated, and must never be
  // learned back into the template (it would flip the learned accounts).
  // Also set when a category is booked against its own direction (money out
  // on an income category, money in on an expense category): the person chose
  // it, so it is not review-gated, but it is a mirrored pair all the same and
  // no rule or template learns from it.
  direction_mismatch?: boolean
  // Dimensions bag applied to the business (expense/revenue) lines of the
  // generated entry: a single-pair counterparty template's learned bag or an
  // explicit categorize param (dimensions PR7). Bank/VAT lines stay untagged.
  // With all_lines_complete it can only be the explicit param (a pattern's
  // learned bags live on its lines), and it overrides the bag of every
  // business_line per key.
  dimensions?: Record<string, string>
}

// VAT journal line (auto-generated)
export interface VatJournalLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  description: string
  // Set on business-type lines materialized from a LinePatternEntry that
  // carries dimensions (dimensions PR7); VAT/tax lines stay untagged.
  dimensions?: Record<string, string>
  // Set on the lines materialized from a business-type LinePatternEntry: the
  // lines an explicit categorize bag tags (buildTransactionEntryLines). VAT,
  // tax and rounding lines never carry it.
  business_line?: boolean
}

// Categorization template source
export type CategorizationTemplateSource = 'sie_import' | 'user_approved' | 'sni_default' | 'auto_learned' | 'ai_corrected'

// Multi-line booking pattern entry
export interface LinePatternEntry {
  account: string
  type: 'business' | 'vat' | 'tax'
  side: 'debit' | 'credit'
  ratio?: number      // proportion of NON-VAT amount (business + tax ratios sum to ~1.0)
  vat_rate?: number   // applied to FULL amount via rate/(1+rate) (vat type only)
  // Dimensions bag ({sie_dim_no: code}) learned from the source vouchers'
  // lines; applied to the materialized line on booking (dimensions PR7).
  // Only preserved by learning when every occurrence agrees.
  dimensions?: Record<string, string>
}

// Per-tenant counterparty-based categorization template
export interface CategorizationTemplate {
  id: string
  // Pre-multi-tenant relic: nullable since 20260711100000 and never written
  // by the learning path anymore. Scoping is company_id.
  user_id: string | null
  company_id: string
  counterparty_name: string
  counterparty_aliases: string[]
  debit_account: string
  credit_account: string
  vat_treatment: TemplateVatTreatment | null
  vat_account: string | null
  category: TransactionCategory | null
  // The box a single reverse-charge pair was last booked in (migration
  // 20261216161000): eu_goods ruta 20, eu_services ruta 21, non_eu_services
  // ruta 22. Null books the EU-service default, as every pair learned before
  // the column. Read through lib/bookkeeping/learned-reverse-charge-box.ts.
  reverse_charge_kind?: ReverseChargeKind | null
  line_pattern: LinePatternEntry[] | null
  // Bag {sie_dim_no: code} learned from the latest tagged booking; applied to
  // the business line on the legacy single-line template path (line_pattern
  // entries carry their own bags on the multi-line path).
  default_dimensions?: Record<string, string>
  occurrence_count: number
  confidence: number
  last_seen_date: string | null
  source: CategorizationTemplateSource
  is_active: boolean
  // Rules ladder (migration 20260907120000): mode is kept in step with
  // is_active by a trigger; corrections counts changed proposals.
  mode: 'proposed' | 'propose' | 'auto' | 'paused'
  corrections: number
  paused_at: string | null
  // Why a person paused the rule, 1 to 200 characters (migration
  // 20261130150000); null when not paused or paused without one, cleared by
  // the trigger when the mode leaves paused. Absent before it ran.
  paused_reason?: string | null
  // A person set the rule to ask for a review on every booking (migration
  // 20261030131517): the row's one click and the Inkorg's open the review.
  always_review?: boolean
  // How far from its earlier amounts the rule may book on its own, in percent:
  // 0, 10 or 25 (migration 20261229194000). Absent before it ran.
  auto_amount_limit?: number
  // How many times what the rule books has changed, from 1 (migration
  // 20261128110000, raised by a trigger only). Absent before it ran.
  version?: number
  created_at: string
  updated_at: string
}

// Booking template library categories
export type BookingTemplateCategory =
  | 'eu_trade'
  | 'tax_account'
  | 'private_transfer'
  | 'salary'
  | 'representation'
  | 'year_end'
  | 'vat'
  | 'financial'
  | 'other'

/**
 * How a booking template's amounts are given when it is used: 'ratio' splits
 * one total by the lines' shares (every template made before migration
 * 20261130037000), 'per_line' takes an amount typed on each line and has no
 * total.
 */
export type BookingTemplateAmountMode = 'ratio' | 'per_line'

// Booking template library line
export interface BookingTemplateLibraryLine {
  account: string
  /** The line's text; empty books and shows the account's name (templateLineLabel). */
  label: string
  side: 'debit' | 'credit'
  type: 'business' | 'vat' | 'settlement'
  ratio?: number
  vat_rate?: number
  /** SIE dimension map on cost/revenue lines only, e.g. {"1":"KS01","6":"P001"}. */
  dimensions?: Record<string, string>
}

// Booking template library entry (system, team, or company-scoped)
export interface BookingTemplateLibrary {
  id: string
  company_id: string | null
  team_id: string | null
  created_by: string | null
  name: string
  description: string
  category: BookingTemplateCategory
  entity_type: 'all' | EntityType
  lines: BookingTemplateLibraryLine[]
  /** Absent on a row read before the column existed, which is 'ratio'. */
  amount_mode?: BookingTemplateAmountMode
  is_system: boolean
  is_active: boolean
  created_at: string
  updated_at: string
}

// Report types
export interface TrialBalanceRow {
  account_number: string
  account_name: string
  account_class: number
  opening_debit: number
  opening_credit: number
  period_debit: number
  period_credit: number
  closing_debit: number
  closing_credit: number
}

export interface IncomeStatementSection {
  title: string
  rows: { account_number: string; account_name: string; amount: number }[]
  subtotal: number
}

export interface IncomeStatementReport {
  revenue_sections: IncomeStatementSection[]
  total_revenue: number
  expense_sections: IncomeStatementSection[]
  total_expenses: number
  financial_sections: IncomeStatementSection[]
  total_financial: number
  net_result: number
  // The statutory lines below are always set by buildIncomeStatementFromRows,
  // the one builder. Optional so report fixtures and hand-built reports
  // elsewhere need not carry them: no consumer computes with them.
  /**
   * Nettoomsättning, BAS 3000-3799, before bokslut entries like every figure
   * here (definitions.basis). See lib/reports/income-definitions.ts.
   */
  nettoomsattning?: number
  /** BAS 3800-3899. */
  aktiverat_arbete?: number
  /** BAS 3900-3999. */
  ovriga_rorelseintakter?: number
  /** Operating result before finansiella poster: total_revenue - total_expenses. */
  rorelseresultat?: number
  /**
   * BAS class 9 in the result's sign, which net_result leaves out, and
   * net_result with it. Only when class 9 is not zero
   * (lib/reports/internal-accounting.ts).
   */
  internal_accounting?: { amount: number; result: number }
  /** Which accounts each figure sums, returned so callers never guess. */
  definitions?: Record<string, { accounts: string; definition: string }>
  period: { start: string; end: string }
}

export interface BalanceSheetSection {
  title: string
  rows: { account_number: string; account_name: string; amount: number }[]
  subtotal: number
}

/**
 * A non-latest fiscal year whose accounts outside the balance sheet do not net
 * to zero: its result was never booked into equity (omföring av årets resultat
 * saknas), or it was closed without its class 9 (class_9_only). The next
 * derived opening balance carries it on the form's closing account
 * (prior_opening_balance_lines), so it no longer shows as a balance-sheet
 * differens; the SIE import names these years.
 */
export interface UntransferredResult {
  fiscal_period_id: string
  period_name: string
  /** What the accounts outside the balance sheet net to (credit-positive = profit), rounded to öre. */
  pl_net: number
  /** The result is in equity: pl_net is class 9 alone, which the year was closed without. */
  class_9_only?: true
}

/**
 * Server-built explanation for an unbalanced balance report. The message is
 * Swedish (user-facing domain messages are Swedish).
 */
export interface BalanceImbalanceDiagnosis {
  differens: number
  message: string
}

export interface BalanceSheetReport {
  asset_sections: BalanceSheetSection[]
  total_assets: number
  equity_liability_sections: BalanceSheetSection[]
  total_equity_liabilities: number
  period: { start: string; end: string }
  /** Present only when the report does not balance. */
  imbalance_diagnosis?: BalanceImbalanceDiagnosis
}

/**
 * Highest POSTED voucher number per series inside a reported window.
 *
 * Reconciliation aid, not statutory (BFL does not require it). Deliberately the
 * last posted number, not `voucher_sequences.last_number`: the sequence counter
 * is an allocation high-water mark that can sit ahead of the books.
 */
export interface LatestVoucherPerSeries {
  series: string
  last_number: number
}

/**
 * The budget a report compares with (accounted#134). `applied` is false when
 * the window cuts a month: a budget is kept per whole month, so the report
 * then shows no budget figures rather than wrong ones.
 */
export interface ReportBudget {
  budget_id: string
  name: string
  is_default: boolean
  applied: boolean
  /** 'YYYY-MM': the months the budget figures cover; null when not applied. */
  from_month: string | null
  to_month: string | null
}

/**
 * Budget against actual for one row: budget in the report's sign, deviation
 * = actual - budget (positive is a better result), deviation_percent =
 * deviation / |budget| in percent, null without a budget.
 */
export interface BudgetComparison {
  budget: number
  deviation: number
  deviation_percent: number | null
}

export interface ResultatrapportRow {
  account_number: string
  account_name: string
  current_period: number
  prior_period: number
  /** Set when the report has an applied budget. */
  budget?: BudgetComparison
}

import type { Class8GroupKey } from '@/lib/reports/class-8-groups'
import type { ReverseChargeKind } from '@/lib/bookkeeping/vat-entries'

/**
 * One block of class 8 in the resultatrapport, as the resultaträkning's
 * uppställningsform splits it (src/lib/reports/class-8-groups.ts).
 */
export interface ResultatrapportSubgroup {
  key: Class8GroupKey
  label: string
  total_label: string
  /** Counted in Resultat efter finansiella poster, which follows the last such block. */
  above_result_after_financial: boolean
  rows: ResultatrapportRow[]
  subtotal_current: number
  subtotal_prior: number
  subtotal_budget?: BudgetComparison
}

export interface ResultatrapportGroup {
  class: number
  class_label: string
  /** Every row of the class, class 8's included. */
  rows: ResultatrapportRow[]
  subtotal_current: number
  subtotal_prior: number
  subtotal_budget?: BudgetComparison
  /** Class 8 only: its rows again, in the uppställningsform's blocks, each with its sum. */
  subgroups?: ResultatrapportSubgroup[]
}

export interface ResultatrapportReport {
  groups: ResultatrapportGroup[]
  /**
   * Resultat efter finansiella poster: classes 3-7 and the class-8 blocks
   * above that line. Omitted when class 8 has no such block.
   */
  result_after_financial?: {
    label: string
    current: number
    prior: number
    budget?: BudgetComparison
  }
  net_result_current: number
  net_result_prior: number
  /**
   * BAS class 9 in the report's sign, which the net result leaves out, and
   * the net result with it. Only when class 9 is not zero in either period
   * (lib/reports/internal-accounting.ts).
   */
  internal_accounting?: { current: number; prior: number; result_current: number; result_prior: number }
  period: { start: string; end: string }
  prior_period: { start: string; end: string } | null
  /** Omitted when the window holds no posted vouchers, or the report is dimension-filtered. */
  latest_vouchers?: LatestVoucherPerSeries[]
  /** The budget asked for (budget_id); its figures sit on the rows when applied. */
  budget?: ReportBudget
  net_result_budget?: BudgetComparison
}

// Resultat per projekt/kostnadsställe: value-as-column P&L matrix over one
// SIE dimension. `code: null` marks the "(Utan dimension)" residual bucket,
// which is computed as Totalt − tagged columns so every row sums exactly to
// its resultatrapport counterpart.
export interface DimensionPnlColumn {
  code: string | null
  name: string | null
}

export interface DimensionPnlRow {
  account_number: string
  account_name: string
  values: number[]
  total: number
  /** With an applied budget: the budget per column and in total, report sign. */
  budget_values?: number[]
  budget_total?: number
}

export interface DimensionPnlGroup {
  class: number
  class_label: string
  rows: DimensionPnlRow[]
  subtotals: number[]
  subtotal_total: number
  budget_subtotals?: number[]
  budget_subtotal_total?: number
}

export interface DimensionPnlReport {
  dimension: { sie_dim_no: string; name: string }
  columns: DimensionPnlColumn[]
  groups: DimensionPnlGroup[]
  net_per_column: number[]
  net_total: number
  period: { start: string; end: string }
  budget?: ReportBudget
  budget_net_per_column?: number[]
  budget_net_total?: number
}

// Resultat across two dimensions (accounted#133): dimension A's values as
// rows, dimension B's as columns, one amount per cell for the measure (the
// result, or the accounts of a range). `code: null` is the "(Utan
// dimension)" row or column; the untagged x untagged cell is the remainder of
// the resultatrapport, so the cells sum exactly to `total`.
export interface DimensionCrossValue {
  code: string | null
  name: string | null
}

export interface DimensionCrossReport {
  dim_a: { sie_dim_no: string; name: string }
  dim_b: { sie_dim_no: string; name: string }
  /** The accounts summed, inclusive; 3000-8999 is the whole result. */
  accounts: { from: string; to: string }
  rows: DimensionCrossValue[]
  columns: DimensionCrossValue[]
  /** cells[row][column], credit minus debit, as in the resultatrapport. */
  cells: number[][]
  row_totals: number[]
  column_totals: number[]
  /** The resultatrapport for the same window and accounts. */
  total: number
  period: { start: string; end: string }
}

/** One line behind a cell of the dimension cross report. */
export interface DimensionCrossLine {
  line_id: string
  journal_entry_id: string
  entry_date: string
  voucher_series: string | null
  voucher_number: number
  description: string | null
  line_description: string | null
  account_number: string
  debit_amount: number
  credit_amount: number
  dimensions: Record<string, unknown>
}

export interface DimensionCrossLinesPage {
  lines: DimensionCrossLine[]
  has_more: boolean
  /** The cursor for the next page (the last line's), null on the last page. */
  next: { after_date: string; after_voucher: number; after_line: string } | null
}

export interface BalansrapportRow {
  account_number: string
  account_name: string
  /** Ingående balans: the balance on the fiscal year's first day (the year's IB). */
  year_ib: number
  /**
   * Ingående saldo: the balance when the chosen range starts, the year's IB
   * plus everything before the range. Equals year_ib for a range that starts
   * on the year's first day.
   */
  ib: number
  ub: number
  /** ub - ib: the movement within the range. */
  period_change: number
}

/**
 * A balance-sheet heading in the Balansrapport (Anläggningstillgångar,
 * Kortfristiga skulder, ...). A heading holds either account rows or
 * subsections, never both; its subtotals are the sum of what it holds.
 */
export interface BalansrapportSection {
  /** K2 section key (lib/bokslut/ixbrl/k2-mapper.ts K2_BR_LAYOUT), or 'unclassified'. */
  key: string
  label: string
  /** "Summa <label>", the line under the section. */
  total_label: string
  /** What to do about the section's accounts; set only on 'unclassified'. */
  note?: string
  rows: BalansrapportRow[]
  sections: BalansrapportSection[]
  subtotal_year_ib: number
  subtotal_ib: number
  subtotal_change: number
  subtotal_ub: number
}

export interface BalansrapportGroup {
  class: number
  class_label: string
  /** Every account of the class, under its ÅRL heading. */
  sections: BalansrapportSection[]
  subtotal_year_ib: number
  subtotal_ib: number
  subtotal_change: number
  subtotal_ub: number
}

export interface BalansrapportReport {
  groups: BalansrapportGroup[]
  total_assets_ub: number
  total_equity_liabilities_ub: number
  /** The running-year result from the result accounts (0 after year-end close). */
  beraknat_resultat: number
  /**
   * total_assets_ub + total_equity_liabilities_ub - beraknat_resultat: 0 when
   * the saldobalans balances, otherwise the opening balance's imbalance
   * (usually an earlier year's result never moved to equity).
   */
  differens: number
  is_balanced: boolean
  period: { start: string; end: string }
  /** Present only when the underlying trial balance does not balance. */
  imbalance_diagnosis?: BalanceImbalanceDiagnosis
  /** Omitted when the window holds no posted vouchers. */
  latest_vouchers?: LatestVoucherPerSeries[]
}

export interface SIEExportOptions {
  fiscal_period_id: string
  company_name: string
  org_number: string | null
  program_name?: string
  /**
   * When true, omit year-end closing verifikat (source_type = 'year_end',
   * and a resultatavslut booked in a previous system or by hand: the
   * 'exclude-all-year-end' set) from #VER and from #RES/#UB calculations.
   * Use when handing the file to systems (e.g. eDeklarera) that do their
   * own closing: including a closing entry would zero out the P&L accounts.
   */
  exclude_year_end_closing?: boolean
  /**
   * The part of the year to export, from resolveSIESelection
   * (lib/reports/sie-export-selection.ts). Absent or null: the complete file.
   */
  selection?: SIESelection | null
}

/** The verifikat of part of a fiscal year: an SIE 4I file, without balances. */
export interface SIESelection {
  /** Inclusive bounds on entry_date, inside the fiscal year. */
  from_date: string
  to_date: string
  /** Null: every series. */
  voucher_series: string[] | null
}

// Input types for creating entries
export interface BankBookingContext {
  transaction_id: string
  cash_account_id: string | null
  /** Explicit sibling move, committed atomically with the voucher. */
  target_cash_account_id?: string
  settlement_account: string
  date: string
  amount: number
  currency: string
}

export interface CreateJournalEntryInput {
  fiscal_period_id: string
  entry_date: string
  description: string
  source_type: JournalEntrySourceType
  source_id?: string
  voucher_series?: string
  notes?: string
  /** Bank-source state used to build the lines, revalidated before posting. */
  bank_booking_context?: BankBookingContext[]
  lines: CreateJournalEntryLineInput[]
}

export interface CreateJournalEntryLineInput {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description?: string
  currency?: string
  amount_in_currency?: number
  exchange_rate?: number
  tax_code?: string
  // SIE dimension map {sie_dim_no: object_code}. Wins per key over the
  // deprecated cost_center/project aliases (normalizeLineDimensions).
  dimensions?: Record<string, string>
  /** @deprecated alias for dimensions['1']: kept for API/MCP compatibility */
  cost_center?: string
  /** @deprecated alias for dimensions['6']: kept for API/MCP compatibility */
  project?: string
}

// ── Pending Operations ────────────────────────────────────────

// The operation types are the keys of the risk-tier table, the one hand-kept
// list (lib/pending-operations/risk-tiers.ts).
import type { PendingOperationType } from '@/lib/pending-operations/risk-tiers'
export type { PendingOperationType }

export type PendingOperationStatus = 'pending' | 'committing' | 'committed' | 'rejected' | 'failed_partial' | 'unknown'

// 'agent_chat' = the in-app AI chat (DB CHECK widened in migration
// 20260519090000_actor_type_agent_chat). 'service_account' = a service
// account's key (20261016120100). 'system' = a suggestion a detector staged
// on its own (lib/suggestions, 20261016200200), labelled 'Accounted'.
export type PendingOperationActorType =
  | 'user'
  | 'api_key'
  | 'mcp_oauth'
  | 'cron'
  | 'agent_chat'
  | 'service_account'
  | 'system'
export type PendingOperationRiskLevel = 'low' | 'medium' | 'high'

export interface PendingOperationAgentMetadata {
  skills_loaded?: string[]
  skill_retrievals?: Array<{ slug: string; retrieved_at: string; body_hash?: string; version?: number }>
  skills_provenance?: 'no_session' | 'unavailable' | 'recent_session' | 'recent_session_truncated'
  conversation_id?: string
  intent_id?: string
  model?: string
  model_version?: string
  prompt_hash?: string
  atoms_loaded?: string[]
  approved_by_user_id?: string
}

/** What a person said was wrong (lib/pending-operations/rejection-categories.ts). */
export type PendingOperationRejectionCategory =
  | 'wrong_category'
  | 'wrong_amount'
  | 'duplicate'
  | 'wrong_period'
  | 'other'

/** A rejection nobody made: expired unanswered, replaced or handled another way, or failed at approval. */
export type PendingOperationSystemRejectionCategory = 'expired' | 'superseded' | 'failed'

export interface PendingOperation {
  id: string
  user_id: string
  company_id: string
  operation_type: PendingOperationType
  status: PendingOperationStatus
  title: string
  params: Record<string, unknown>
  preview_data: Record<string, unknown>
  result_data: Record<string, unknown> | null
  // Stream 2 Phase 1: actor model
  actor_type: PendingOperationActorType
  actor_id: string | null
  actor_label: string | null
  risk_level: PendingOperationRiskLevel
  // Stream 2 Phase 3: agent provenance (populated by chat loop, NULL for user-staged)
  agent_metadata: PendingOperationAgentMetadata | null
  // Stream 2 Phase 4: structured rejection so the agent can learn from "no"
  rejection_category: PendingOperationRejectionCategory | PendingOperationSystemRejectionCategory | null
  rejection_reason: string | null
  // Set by accounted_stage_across_companies: every operation staged in one
  // cross-company call shares the id. NULL for every other staging path.
  batch_id?: string | null
  // Why the stager proposes it, as given when staging (migration
  // 20261028210000). Optional: absent on a row read before the column exists.
  agent_reason?: string | null
  // The proposal's number in its company, assigned by the database at insert
  // and never changed (migration 20261117192101). Absent on a row read before
  // the column exists, null on a proposal decided before it: read it through
  // operationNumberOf (lib/pending-operations/operation-number.ts).
  operation_number?: number | null
  // The title as a message in the app's catalogues (migration
  // 20261204002000, lib/pending-operations/staged-title.ts), so the queue
  // says it in the viewer's language. Absent on a row read before the column
  // exists, null on one staged without a message: `title` is shown then.
  title_i18n?: unknown
  created_at: string
  resolved_at: string | null
  updated_at: string
}

// Onboarding progress for new user checklist
export interface OnboardingProgress {
  hasCustomers: boolean
  hasInvoices: boolean
  hasBankConnected: boolean
  hasSIEImport: boolean
  /** True when the active user has a stored Skatteverket OAuth token. */
  hasSkatteverketConnected: boolean
  /** True when the company has ever received an item in the document inbox. */
  hasInboxItems: boolean
}

export type InitialSetupPath = 'migration' | 'bank' | 'fresh'

export interface InitialSetupState {
  path: InitialSetupPath | null
  completedAt: string | null
  dismissedAt: string | null
}

// ============================================================
// Calendar & Deadline Types
// ============================================================

// Tax deadline types (Swedish Skatteverket)
export type TaxDeadlineType =
  | 'moms_monthly'
  | 'moms_quarterly'
  | 'moms_yearly'
  | 'f_skatt'
  | 'arbetsgivardeklaration'
  | 'skatteinbetalning'
  | 'inkomstdeklaration_ef'
  | 'inkomstdeklaration_ab'
  | 'inkomstdeklaration_ekonomisk_forening'
  | 'inkomstdeklaration_ideell_forening'
  | 'arsredovisning'
  | 'arsredovisning_ekonomisk_forening'
  | 'arsstamma'
  | 'foreningsstamma'
  | 'forenklat_arsbokslut'
  | 'periodisk_sammanstallning'
  | 'kontrolluppgifter'
  | 'rot_rut_begaran'
  | 'oss_quarterly'
  | 'ioss_monthly'
  | 'intrastat_monthly'
  | 'punktskatt_monthly'
  | 'fyllnadsinbetalning'
  | 'kvarskatt'

export type TaxAssessmentDecisionType = 'final' | 'reassessment'

export interface TaxAssessmentNotice {
  id: string
  company_id: string
  user_id: string | null
  fiscal_period_id: string
  decision_type: TaxAssessmentDecisionType
  decision_date: string
  payment_due_date: string
  archived_at: string | null
  created_at: string
  updated_at: string
  fiscal_period?: Pick<FiscalPeriod, 'id' | 'name' | 'period_start' | 'period_end'>
}

// Deadline status workflow
export type DeadlineStatus =
  | 'upcoming'       // More than 14 days away
  | 'action_needed'  // Within 14 days, needs attention
  | 'in_progress'    // User is working on it
  | 'submitted'      // Submitted to Skatteverket
  | 'confirmed'      // Confirmed/acknowledged
  | 'overdue'        // Past due date without submission

// Deadline source
export type DeadlineSource = 'system' | 'user'

// Deadline types
export type DeadlineType = 'delivery' | 'invoicing' | 'report' | 'tax' | 'other'
export type DeadlinePriority = 'critical' | 'important' | 'normal'

// Deadline record
export interface Deadline {
  id: string
  user_id: string
  company_id: string
  title: string
  due_date: string
  due_time: string | null
  deadline_type: DeadlineType
  priority: DeadlinePriority
  is_completed: boolean
  completed_at: string | null
  customer_id: string | null
  is_auto_generated: boolean
  notes: string | null
  created_at: string
  updated_at: string

  // Tax deadline fields
  tax_deadline_type: TaxDeadlineType | null
  tax_period: string | null
  source: DeadlineSource
  reminder_offsets: number[] | null
  status: DeadlineStatus
  status_changed_at: string
  // Durable opt-out for system deadlines: hidden everywhere, never
  // recreated by the generator or the backfill cron.
  dismissed_at: string | null
  linked_report_type: string | null
  linked_report_period: Record<string, unknown> | null
  tax_assessment_notice_id: string | null
  // Arkiv: set on deadlines derived from a document (an agreement's notice
  // or end date); source_key is the idempotency key of the derivation.
  source_document_id: string | null
  source_key: string | null

  // Relations
  customer?: Customer
  source_document?: { file_name: string } | null
}

// ============================================================
// Calendar Feed Types (ICS)
// ============================================================

// Calendar feed for Apple Calendar / Google Calendar sync
export interface CalendarFeed {
  id: string
  user_id: string
  company_id: string
  feed_token: string
  is_active: boolean
  include_tax_deadlines: boolean
  include_invoices: boolean
  last_accessed_at: string | null
  access_count: number
  created_at: string
  updated_at: string
}

// ============================================================
// Invoice Inbox Types
// ============================================================

// 'processing' is the staged-upload in-flight state: the row exists (instant
// receipt ack) but AI extraction has not landed yet; extracted_data is NULL
// until the deferred worker (or the sweep cron) flips it to 'received'.
export type InboxItemStatus = 'received' | 'processing' | 'error'
export type InboxItemSource = 'email' | 'upload' | 'whatsapp' | 'mail_hunt' | 'peppol'

/**
 * active: the company's address. previous: an earlier address a rename kept,
 * still receiving (rename_company_inbox). deprecated: retired, the webhook
 * answers 410 (rotate_company_inbox). blocked: refused.
 */
export type CompanyInboxStatus = 'active' | 'previous' | 'deprecated' | 'blocked'

export interface CompanyInbox {
  id: string
  company_id: string
  local_part: string
  status: CompanyInboxStatus
  slug_seed: string
  created_at: string
  updated_at: string
  deprecated_at: string | null
}

export type CompanySendingDomainStatus = 'pending' | 'verified' | 'failed'

// A DNS record the user must publish to verify their custom sending domain
// (verbatim from the Resend domains API).
export interface SendingDomainDnsRecord {
  record: string
  name: string
  value: string
  type: string
  ttl: string
  status: string
  priority?: number
}

// Opt-in per-company sender identity for invoice and signing email. Only a row with
// status = 'verified' AND enabled = true changes the From header; everything
// else falls back to the platform sender.
export interface CompanySendingDomain {
  id: string
  company_id: string
  domain: string
  status: CompanySendingDomainStatus
  sender_local_part: string
  sender_name: string | null
  enabled: boolean
  resend_domain_id: string | null
  dns_records: SendingDomainDnsRecord[] | null
  verified_at: string | null
  last_checked_at: string | null
  created_at: string
  updated_at: string
}

export interface InvoiceInboxItem {
  id: string
  user_id: string
  company_id: string
  status: InboxItemStatus
  source: InboxItemSource
  email_from: string | null
  email_subject: string | null
  email_received_at: string | null
  email_body_text: string | null
  resend_email_id: string | null
  resend_attachment_id: string | null
  // Declared kind: the +lev / +ver plus-address tag (migration 20260901210000),
  // the type Arkiv queued it as, or a person's type in Dokument. Wins over
  // extracted_data.documentKind in the inbox UI.
  kind_hint?: 'supplier_invoice' | 'receipt' | null
  document_id: string | null
  extracted_data: Record<string, unknown> | null
  matched_supplier_id: string | null
  created_supplier_invoice_id: string | null
  matched_transaction_id: string | null
  created_journal_entry_id: string | null
  error_message: string | null
  raw_email_payload: Record<string, unknown> | null

  // WhatsApp channel (migration 20260802092000). whatsapp_message_id links
  // back to the delivering chat message; channel_context holds verified
  // human answers from the chat (kept OUT of extracted_data on purpose:
  // retry-extraction overwrites that container wholesale).
  whatsapp_message_id?: string | null
  channel_context?: InboxChannelContext | null

  // Audit chain (processing_history correlation)
  correlation_id: string | null

  // Match on arrival (migration 20261017010000): the bank row the item looks
  // already paid by, a proposal and never a link (lib/documents/inbox-bank-match.ts).
  bank_match_transaction_id?: string | null
  bank_match_basis?: 'rule_ocr_reference' | 'rule_counterparty' | 'rule_amount_date' | null
  bank_match_evidence_level?: 'exakt' | 'stark' | 'trolig' | 'mojlig' | null
  bank_match_checked_at?: string | null
  bank_match_source_key?: string | null
  // Why the last check proposed nothing (migration 20261204143000).
  bank_match_no_match_reason?: 'not_searchable' | 'no_bank_row' | 'several_bank_rows' | 'other_underlag' | 'no_agreement' | null

  created_at: string
  updated_at: string

  // Relations (populated when fetched)
  document?: DocumentAttachment
  supplier?: Supplier
  supplier_invoice?: SupplierInvoice
}

import type { IntakeSourceId } from '@/lib/intake/sources'

// Chat-sourced context attached to an inbox item. `raw_answer` + timestamps
// double as the Skatteverket representation documentation trail.
export interface InboxChannelContext {
  /**
   * Which intake wrote this. 'mail_hunt' rows carry the mail_* fields below;
   * everything else on this type belongs to the WhatsApp branch and is absent
   * on them. Absent on a row whose only context is intake_source (an item
   * Arkiv queued, an MCP upload).
   */
  channel?: 'whatsapp' | 'mail_hunt' | 'peppol' | 'partner_api'
  /**
   * The canonical door (lib/intake/sources.ts), stamped by a writer that knows
   * it when the source column cannot say: Arkiv queueing a document that came
   * in through another door, the MCP upload tools, a partner delivery
   * (POST /api/v1/companies/{id}/inbox-items is source 'upload' with
   * intake_source 'partner_api'). Readers resolve it with
   * intakeSourceForInboxItem, which falls back to the legacy columns.
   */
  intake_source?: IntakeSourceId
  /** Partner delivery: the name of the API key that delivered it. */
  partner_key_label?: string | null
  /** Partner delivery: the partner's own id for it (external_ref). */
  external_ref?: string | null
  /**
   * Kivra or Billo delivery (lib/digital-mailboxes/receive.ts): the mailbox's
   * own kind of the document, what the door said it is before it was read.
   * Never a kind hint: the inflow sorter reads it below the reading
   * (lib/intake/sorter.ts doorContextOf).
   */
  mailbox_kind?: 'invoice' | 'receipt' | 'letter' | 'other' | null
  /** Set by lib/invoices/peppol-inbox-delivery.ts: provenance of a received e-invoice. */
  peppol_provider?: string | null
  /** The provider's id for the received document (Qvalia integrationId). */
  peppol_document_id?: string | null
  peppol_document_type?: 'Invoice' | 'CreditNote' | null
  peppol_sender_endpoint?: string | null
  /** Archived exact UBL XML, when the inbox document is a rendering (embedded PDF) instead. */
  peppol_xml_document_id?: string | null
  /** Set by lib/stripe/billing-invoice-inbox.ts: Accounted's own paid subscription invoice, by Stripe's id and number. */
  stripe_invoice_id?: string | null
  stripe_invoice_number?: string | null
  /**
   * Which connected mailbox the document came out of, by its address: set by
   * lib/receipt-hunt/ingest.ts and by the mailbox reader's door
   * (lib/intake/received-mail.ts ReceivedMailDoor.mailbox).
   */
  mail_mailbox?: string | null
  /**
   * Filed here by another company's mailbox, because the document is this
   * company's (lib/operations/inbox-whose.ts): that company's id. Such an item
   * is never moved again.
   */
  filed_from_company_id?: string | null
  /**
   * When the one-time re-check of older open items claimed this one
   * (invoice-inbox lib/recheck-open-mail.ts): it is never re-checked again.
   */
  rechecked_at?: string | null
  mail_provider?: 'gmail' | 'microsoft' | null
  mail_subject?: string | null
  mail_from?: string | null
  mail_received_at?: string | null
  caption?: string | null
  company_selected_via?: 'button' | 'list' | 'numbered' | 'pin' | 'default' | 'single'
  representation?: {
    participants: { name: string; company: string | null }[]
    purpose: string | null
    event_date: string | null
    raw_answer: string
    answered_at: string
    /** True when the user answered `nej` (or the LLM read a denial): the
     *  receipt is NOT representation and the question is settled. */
    denied?: boolean
  }
  user_note?: string | null
  /** What the user actually typed when answering a context question, kept
   *  next to the LLM paraphrase in user_note. The paraphrase is what renders;
   *  this is the durable human answer, mirroring the representation branch
   *  (whatsapp_messages.body_text is purged at 90 days, so it is no trail). */
  context_answer?: {
    raw_answer: string
    answered_at: string
  }
  quality?: {
    resend_requested_at: string
    resent?: boolean
    /** Set on the OLD item when a re-sent, sharper file created a fresh item
     *  (WORM archive + anchored-doc invariant forbid swapping the document
     *  out from under the original). */
    superseded?: boolean
  }
  pending_question?: {
    type: 'representation' | 'context' | 'resend'
    asked_at: string
    status: 'open' | 'answered' | 'moved_to_app'
  }
}

// ============================================================
// WhatsApp Channel Types (migrations 20260802090000/091000)
// ============================================================

export interface WhatsAppPhoneLink {
  id: string
  /** The person the number belongs to. Null on a company link (migration 20261214171347). */
  user_id: string | null
  /** A company link: the one company the number files into, for a sender with no login. */
  company_id: string | null
  /** A company link: the member who minted its code; receipts are filed on their behalf. */
  created_by: string | null
  phone_hash: string
  phone_enc: string
  phone_masked: string
  wa_profile_name: string | null
  default_company_id: string | null
  last_company_id: string | null
  verified_at: string
  revoked_at: string | null
  muted_at: string | null
  /** The questions from the company's question list are off for this link (migration 20261203192100). */
  questions_off_at: string | null
  last_message_at: string | null
  created_at: string
  updated_at: string
}

export type WhatsAppConversationState =
  | 'idle'
  | 'awaiting_company'
  | 'awaiting_representation'
  | 'awaiting_context'
  | 'awaiting_resend'

export interface WhatsAppConversation {
  id: string
  phone_link_id: string
  state: WhatsAppConversationState
  context: Record<string, unknown>
  company_id: string | null
  service_window_expires_at: string | null
  debounce_until: string | null
  pending_ack: boolean
  last_inbound_at: string | null
  last_outbound_at: string | null
  created_at: string
  updated_at: string
}

export type WhatsAppMessageProcessingStatus =
  | 'received'
  | 'processing'
  | 'done'
  | 'skipped'
  | 'error'

export interface WhatsAppMessage {
  id: string
  direction: 'inbound' | 'outbound'
  wamid: string | null
  sender_phone_hash: string | null
  phone_link_id: string | null
  conversation_id: string | null
  message_type: string
  body_text: string | null
  media_id: string | null
  media_mime: string | null
  media_sha256: string | null
  media_filename: string | null
  raw_payload: Record<string, unknown> | null
  processing_status: WhatsAppMessageProcessingStatus
  attempts: number
  error_message: string | null
  inbox_item_id: string | null
  delivery_status: string | null
  correlation_id: string | null
  /** When a combined burst ack (M4/M5) covered this ingested row.
   *  NULL = not yet acked (the burst winner's work queue). */
  acked_at: string | null
  created_at: string
  updated_at: string
}

// ============================================================
// VAT Declaration Types (Momsdeklaration)
// ============================================================

// VAT period type
export type VatPeriodType = MomsPeriod

// VAT declaration rutor (boxes) according to SKV 4700
// Complete set of all 30 boxes in the momsdeklaration form.
export interface VatDeclarationRutor {
  // Momspliktig försäljning (taxable sales basis, all rates combined)
  ruta05: number  // Momspliktig försäljning (excl. ruta 06, 07, 08)
  ruta06: number  // Momspliktiga uttag (always 0 for most users)
  ruta07: number  // Vinstmarginalbeskattning (always 0 for most users)
  ruta08: number  // Hyresinkomster frivillig beskattning (always 0 for most users)

  // Utgående moms (Output VAT per rate)
  ruta10: number  // Utgående moms 25%
  ruta11: number  // Utgående moms 12%
  ruta12: number  // Utgående moms 6%

  // Inköp vid omvänd skattskyldighet (reverse charge purchase bases)
  ruta20: number  // Inköp av varor från annat EU-land
  ruta21: number  // Inköp av tjänster från annat EU-land
  ruta22: number  // Inköp av tjänster från land utanför EU
  ruta23: number  // Inköp av varor i Sverige (construction reverse charge goods)
  ruta24: number  // Övriga inköp av tjänster i Sverige (domestic reverse charge)

  // Utgående moms omvänd skattskyldighet (self-assessed output VAT on reverse charge)
  ruta30: number  // Utgående moms 25% omvänd skattskyldighet
  ruta31: number  // Utgående moms 12% omvänd skattskyldighet
  ruta32: number  // Utgående moms 6% omvänd skattskyldighet

  // EU och export försäljning
  ruta35: number  // Varuförsäljning till annat EU-land
  ruta36: number  // Varuförsäljning utanför EU (export)
  ruta37: number  // Mellanmans inköp vid trepartshandel
  ruta38: number  // Mellanmans försäljning vid trepartshandel
  ruta39: number  // Försäljning av tjänster till annat EU-land (reverse charge)
  ruta40: number  // Övrig försäljning av tjänster utomlands
  ruta41: number  // Försäljning med omvänd skattskyldighet (Sverige)
  ruta42: number  // Övrig momsfri försäljning m.m.

  // Ingående moms (Input VAT)
  ruta48: number  // Ingående moms att dra av

  // Moms att betala eller få tillbaka
  ruta49: number  // Moms att betala (positive) eller återfå (negative)

  // Import (via Tullverket)
  ruta50: number  // Beskattningsunderlag vid import
  ruta60: number  // Utgående moms 25% import
  ruta61: number  // Utgående moms 12% import
  ruta62: number  // Utgående moms 6% import
}

/**
 * A revenue (class 3) account whose period balance reaches no ruta on the
 * momsdeklaration. `amount` is the net credit balance (credit minus debit),
 * rounded to öre: negative for a net debit such as a lämnad rabatt.
 */
/** See VatDeclaration.kontantmetodCutoff. */
export interface KontantmetodCutoffVatFacts {
  /** Fiscal years ending inside the VAT period whose cut-off is not complete. */
  incompleteYearEnds: Array<{ fiscal_period_id: string; period_end: string }>
  /** Period ends of legacy cut-offs (with vändning) that have verifikat inside the VAT period. */
  legacyCutoffPeriodEnds: string[]
  /** True when the check could not run: never read as "complete". */
  unavailable?: boolean
}

export interface VatRevenueAccountWithoutRuta {
  account_number: string
  account_name: string
  amount: number
}

/**
 * A moms account (BAS 2610-2649) whose period balance reaches no ruta on the
 * momsdeklaration. `amount` is the balance on the account's own side, rounded
 * to öre: credit for utgående moms (2610-2639), debit for ingående (2640-2649).
 */
export interface VatAccountWithoutRuta {
  account_number: string
  account_name: string
  amount: number
}

/**
 * How Skatteverket's stored decisions placed a helårsmoms period
 * (resolvePeriodDates, lib/reports/vat-declaration.ts). Only for a räkenskapsår
 * in which Skatteverket decided an earlier period on its own: the trace of a
 * switch to helårsmoms, after which the period ending with the räkenskapsår
 * covers only the months after the last of them.
 *
 * `applied`: the period starts on `remainderStart`, because Skatteverket's
 * decision for the period ending with the räkenskapsår equals the books' net
 * for those months. Otherwise the period is the whole räkenskapsår, and the
 * fields say why: no decision with an amount for that period is stored
 * (`yearEndDecidedNet` null), or its amount is not the books' (`remainderNet`).
 */
export interface HelarsmomsDecisions {
  applied: boolean
  /** The räkenskapsår's first day: where the period starts when not applied. */
  fiscalYearStart: string
  /** The last redovisningsperiod (YYYYMM, its last month) Skatteverket decided inside the räkenskapsår before its last month. */
  lastDecidedPeriod: string
  /** The first day after that period: where the period starts when applied. */
  remainderStart: string
  /** The redovisningsperiod of the räkenskapsår's last month (YYYYMM). */
  yearEndPeriod: string
  /** Ruta 49 as Skatteverket decided it for yearEndPeriod, whole kronor; null when no such decision, or none with an amount, is stored. */
  yearEndDecidedNet: number | null
  /** The books' net as filed from remainderStart to the period end, whole kronor; null when there was no decided amount to compare it with. */
  remainderNet: number | null
}

/**
 * One momssats of a period under förenklad vinstmarginalbeskattning (ML
 * 2023:200 20 kap. 14 and 15 §§, lib/reports/vat-vmb-forenklad.ts), all amounts in
 * öre. The margin of a momssats is offset only within it, and the excess of
 * purchases over sales is carried only into its own later margin.
 */
export interface VatVmbForenkladGroup {
  /** 'sats:25', 'sats:12' or 'sats:6'; 'konto:<number>' for a VMB account that states no momssats, carried on its own. */
  key: string
  /** The momssats, 0.25, 0.12 or 0.06; null for an account that states none. */
  rate: number | null
  /** The ruta 07 accounts summed into the margin, e.g. 3211 and 4211. */
  accounts: string[]
  /** The period's margin as the books give it: what the accounts add to ruta 07, sales less purchases and the moms on the margin. */
  margin: number
  /** The earlier periods' purchases above their sales, added to this period's purchases (20 kap. 15 §). */
  carriedIn: number
  /** What ruta 07 takes: the margin less the excess carried in, never below 0. */
  declared: number
  /** This period's purchases, with the excess carried in, above its sales: added to the next period's purchases. */
  carriedOut: number
}

/** The declaration's förenklad vinstmarginalbeskattning: see VatDeclaration.vmbForenklad. */
export interface VatVmbForenklad {
  /** company_settings.vat_vmb_forenklad: true applies förenklad VMB, false does not, null not answered. */
  answer: boolean | null
  /** Only when `answer` is true: each momssats with a margin or an excess, highest momssats first. */
  groups?: VatVmbForenkladGroup[]
}

// VAT declaration response
export interface VatDeclaration {
  period: {
    type: VatPeriodType
    year: number
    period: number  // 1-12 for monthly, 1-4 for quarterly, 1 for yearly
    start: string   // YYYY-MM-DD
    end: string     // YYYY-MM-DD
  }
  rutor: VatDeclarationRutor
  /**
   * Period debit/credit totals for the two reverse-charge INPUT VAT accounts,
   * keyed by account number: 2645 (beräknad ingående moms på förvärv från
   * utlandet) and 2647 (ingående moms, omvänd betalningsskyldighet i Sverige).
   *
   * Carried so a caller that reads the declaration over HTTP can hand
   * `runVatDeclarationChecks` its optional per-account totals and get the sharp
   * RC_INPUT_VAT_MISMATCH comparison (rutor 30-32 against 2645/2647) instead of
   * the ruta 48 fallback, which ordinary debiterad ingående moms on 2641 masks.
   * Only this pair travels, not the whole totals map: the check reads nothing
   * else, and the response stays small rather than publishing every VAT account
   * balance in the period.
   *
   * Optional because it crosses a JSON boundary. A client parsing a response
   * from an older deploy must fall back to the ruta 48 form instead of reading
   * absent accounts as zero, which would invert the check into a false alarm.
   * Rebuild the map with `rcInputTotalsFromDeclaration()`
   * (lib/reports/vat-declaration.ts), never by hand.
   */
  rcInputAccountTotals?: Record<string, { debit: number; credit: number }>
  /**
   * True when a reverse-charge purchase of the period states a deduction
   * share (supplier_invoice_items.reverse_charge_deduction_share): the input
   * moms on 2645/2647 is then below the output moms in rutor 30-32 by the
   * company's own statement (ML 2023:200 13 kap. 29 §), ruta 48 at zero
   * included. RC_INPUT_VAT_MISMATCH stays a warning a person can review
   * instead of blocking the close. Absent means no share was stated (or an
   * older deploy), and the checks judge as before.
   */
  rcDeductionShareStated?: boolean
  /**
   * Net debit balance of the reverse-charge BASIS accounts (44xx/45xx),
   * grouped per momssats: r25/r12/r6. Carried so a caller that reads the
   * declaration over HTTP can hand `withRcBasisGapFindings` its downgrade
   * evidence (lib/reports/vat-filing-gate.ts): rutor 20-24 are partitioned by
   * purchase type, not rate, so the per-rate identity against rutor 30-32 is
   * only computable from these account-level figures.
   *
   * Optional because it crosses a JSON boundary: a client parsing a response
   * from an older deploy must keep the blocking per-voucher behavior rather
   * than fabricate zeros, which would read as "no basis booked at any rate"
   * and block correct periods. Produced by `rcBasisTotalsByRate()`, never by
   * hand.
   */
  rcBasisByRate?: { r25: number; r12: number; r6: number }
  /**
   * The VMB output VAT of the period, 2616/2626/2636 as rutor 10-12 read them,
   * per momssats: r25/r12/r6. Carried so a caller that reads the declaration
   * over HTTP can hand `runVatDeclarationChecks` the input for
   * VMB_BASE_VAT_MISMATCH, which holds ruta 07 against the underlag this moms
   * was computed on. Produced by `vmbOutputVatByRate()`
   * (lib/reports/vat-declaration.ts), never by hand.
   *
   * Optional because it crosses a JSON boundary: absent on a response from an
   * older deploy, and then the check stays silent rather than guessing.
   */
  vmbOutputVatByRate?: { r25: number; r12: number; r6: number }
  /**
   * The negative vinstmarginal of the period (below 0, in öre) that ruta 07
   * does not carry: Skatteverket's "Om vinstmarginalen är negativ skriver du 0
   * kronor" (Fylla i momsdeklarationen, Fält 07), so rutor.ruta07 holds 0.
   * Feeds VMB_NEGATIVE_MARGIN. Produced by `declareVinstmarginal()`
   * (lib/reports/vat-declaration.ts), never by hand; absent when the margin
   * is not negative, or on a response from an older deploy.
   */
  negativeVinstmarginal?: number
  /**
   * Verifikat of the period that book the price of one of its asset sales, or
   * of an advance from a customer, on a försäljningskonto as well, without
   * moms: ruta 05 has the price from the asset register or from 242x already.
   * `reversedElsewhere`: its storno is dated in another period. Changes no
   * figure, feeds SALES_OUTPUT_VAT_SHORTFALL.
   * Produced by `fetchAssetSalesBookedTwice()` (lib/reports/vat-declaration.ts),
   * never by hand; absent when there are none, null when they could not be read.
   */
  assetSalesBookedTwice?: Array<{ voucher: string; amount: number; reversedElsewhere?: true }> | null
  /**
   * The price of advances from customers delivered or paid back in the period
   * and paid in an earlier one that had ended by December 2026: its return may
   * have been filed without the price in ruta 05. Per payment, with the oldest
   * counted as used first. Changes no figure, feeds ADVANCE_PAID_EARLIER. Produced by `fetchCustomerAdvancesOfPeriod()`
   * (lib/reports/vat-declaration.ts), never by hand; absent when there is none.
   */
  advancesPaidEarlier?: Array<{ voucher: string; paid: string; amount: number }>
  /**
   * Förenklad vinstmarginalbeskattning (ML 2023:200 20 kap. 14 and 15 §§), for
   * a company with accounts in ruta 07: its answer whether it applies it
   * (company_settings.vat_vmb_forenklad, null when not answered), and when it
   * does, per momssats, the margin, the excess carried in from earlier periods,
   * what ruta 07 takes and the excess carried to the next period. Produced by
   * `computeVatDeclaration()` (lib/reports/vat-declaration.ts), never by hand;
   * absent for a company without VMB accounts, or on a response from an older
   * deploy.
   */
  vmbForenklad?: VatVmbForenklad
  /**
   * Class 3 accounts with a balance in the period that the declaration puts in
   * no ruta: no momskod, no momssats and no fixed BAS ruta (#3387). Carried so
   * a caller that reads the declaration over HTTP can hand
   * `runVatDeclarationChecks` the input for REVENUE_ACCOUNT_WITHOUT_RUTA.
   * Produced by `revenueAccountsWithoutRuta()` (lib/reports/vat-declaration.ts),
   * never by hand.
   *
   * Optional because it crosses a JSON boundary: absent on a response from an
   * older deploy, and then the check stays silent rather than guessing.
   */
  revenueAccountsWithoutRuta?: VatRevenueAccountWithoutRuta[]
  /**
   * Moms accounts (BAS 2610-2649) with a balance in the period that the
   * declaration puts in no ruta: not in the fixed BAS map and no momsruta of
   * the company's own. Carried so a caller that reads the declaration over
   * HTTP can hand `runVatDeclarationChecks` the input for
   * VAT_ACCOUNT_WITHOUT_RUTA. Produced by `vatAccountsWithoutRuta()`
   * (lib/reports/vat-declaration.ts), never by hand.
   *
   * Optional because it crosses a JSON boundary: absent on a response from an
   * older deploy, and then the check stays silent rather than guessing.
   */
  vatAccountsWithoutRuta?: VatAccountWithoutRuta[]
  /**
   * The kontantmetoden year-end cut-off facts for this VAT period (#3440):
   * fiscal years of a cash company ending inside it whose cut-off is not
   * complete, and legacy cut-offs with vändning booked inside it. Feeds the
   * KONTANTMETOD_CUTOFF_INCOMPLETE and LEGACY_KONTANTMETOD_VANDNING warnings.
   * Produced by `fetchKontantmetodCutoffVatFacts()`
   * (lib/vat/kontantmetod-cutoff-vat-facts.ts), only by the routes that serve
   * the declaration for review; absent means "not checked", never "complete".
   */
  kontantmetodCutoff?: KontantmetodCutoffVatFacts
  /**
   * A helårsmoms period of a räkenskapsår in which Skatteverket decided an
   * earlier period on its own: where the period starts and why (see
   * HelarsmomsDecisions). Absent for every other period.
   */
  helarsmomsDecisions?: HelarsmomsDecisions
  // Supporting data
  /**
   * Verifikat in the period from customer invoices (booking, payment, cash
   * payment, credit note), not invoices: a paid invoice counts twice.
   */
  invoiceCount: number
  /** Verifikat in the period booked from bank transactions. */
  transactionCount: number
  // Breakdown by source
  breakdown: {
    invoices: {
      ruta05: number
      ruta06: number
      ruta07: number
      ruta10: number
      ruta11: number
      ruta12: number
      ruta39: number
      ruta40: number
      // Per-rate base amounts for UI display
      base25: number
      base12: number
      base6: number
    }
    transactions: {
      ruta48: number  // Ingående moms from categorized expenses
    }
    receipts: {
      ruta48: number  // Ingående moms from receipts
    }
    reverseCharge: {
      ruta20: number
      ruta21: number
      ruta22: number
      ruta23: number
      ruta24: number
      ruta30: number
      ruta31: number
      ruta32: number
    }
  }
}

// Labels for VAT rutor
export const VAT_RUTA_LABELS: Record<keyof VatDeclarationRutor, string> = {
  ruta05: 'Momspliktig försäljning',
  ruta06: 'Momspliktiga uttag',
  ruta07: 'Vinstmarginalbeskattning',
  ruta08: 'Hyresinkomster (frivillig beskattning)',
  ruta10: 'Utgående moms 25%',
  ruta11: 'Utgående moms 12%',
  ruta12: 'Utgående moms 6%',
  ruta20: 'Inköp av varor från annat EU-land',
  ruta21: 'Inköp av tjänster från annat EU-land',
  ruta22: 'Inköp av tjänster från land utanför EU',
  ruta23: 'Inköp av varor i Sverige',
  ruta24: 'Övriga inköp av tjänster i Sverige',
  ruta30: 'Utgående moms 25% (omvänd skattskyldighet)',
  ruta31: 'Utgående moms 12% (omvänd skattskyldighet)',
  ruta32: 'Utgående moms 6% (omvänd skattskyldighet)',
  ruta35: 'Varuförsäljning till annat EU-land',
  ruta36: 'Varuförsäljning utanför EU (export)',
  ruta37: 'Mellanmans inköp vid trepartshandel',
  ruta38: 'Mellanmans försäljning vid trepartshandel',
  ruta39: 'Försäljning av tjänster till EU-land',
  ruta40: 'Övrig försäljning av tjänster utomlands',
  ruta41: 'Försäljning med omvänd skattskyldighet (Sverige)',
  ruta42: 'Övrig momsfri försäljning m.m.',
  ruta48: 'Ingående moms att dra av',
  ruta49: 'Moms att betala/återfå',
  ruta50: 'Beskattningsunderlag vid import',
  ruta60: 'Utgående moms 25% import',
  ruta61: 'Utgående moms 12% import',
  ruta62: 'Utgående moms 6% import',
}

// ============================================================
// Event Payload Placeholder Types
// ============================================================

/** Credit note is an invoice with a credited_invoice_id */
export interface CreditNote extends Invoice {
  credited_invoice_id: string
}

// ============================================================
// Document Archive Types
// ============================================================

export type DocumentUploadSource =
  | 'camera'
  | 'file_upload'
  | 'email'
  | 'e_invoice'
  | 'scan'
  | 'api'
  | 'system'
  | 'whatsapp'
  /** Fetched by the receipt hunt out of a connected mailbox. */
  | 'mail_hunt'

export interface DocumentAttachment {
  id: string
  user_id: string
  company_id: string
  storage_path: string
  file_name: string
  file_size_bytes: number | null
  mime_type: string | null
  sha256_hash: string
  version: number
  original_id: string | null
  superseded_by_id: string | null
  is_current_version: boolean
  uploaded_by: string | null
  upload_source: DocumentUploadSource | null
  digitization_date: string | null
  journal_entry_id: string | null
  journal_entry_line_id: string | null
  prev_version_hash: string | null
  last_integrity_check_at: string | null
  created_at: string
  updated_at: string
}

// ============================================================
// Audit Log Types
// ============================================================

export type AuditAction =
  | 'INSERT'
  | 'UPDATE'
  | 'DELETE'
  | 'COMMIT'
  | 'REVERSE'
  | 'CORRECT'
  | 'LOCK_PERIOD'
  | 'CLOSE_PERIOD'
  | 'DOCUMENT_DELETE_BLOCKED'
  | 'RETENTION_BLOCK'
  | 'SECURITY_EVENT'
  | 'INTEGRITY_FAILURE'
  | 'COMMITTED_AT_OVERRIDE'
  | 'RESET_SNAPSHOT'
  // A guard that warns before a booking was deliberately overridden. Which
  // guard, what it would have flagged and the voucher it was overridden for
  // live in new_state (migration 20260914150102).
  | 'GUARD_BYPASSED'

export interface AuditLogEntry {
  id: string
  // Nullable in the database and genuinely null in practice: write_audit_log()
  // falls back to auth.uid(), which is NULL for a service-role or global write
  // (the company-less salary_payroll_config rows are the standing example).
  user_id: string | null
  company_id: string | null
  action: AuditAction
  table_name: string | null
  record_id: string | null
  actor_id: string | null
  actor_type: 'user' | 'api_key' | 'mcp_oauth' | 'cron' | 'agent_chat' | 'system' | 'service_account' | null
  actor_label: string | null
  old_state: Record<string, unknown> | null
  new_state: Record<string, unknown> | null
  description: string | null
  created_at: string
}

// ============================================================
// Voucher Gap Detection
// ============================================================

export interface VoucherGap {
  gap_start: number
  gap_end: number
  series: string
}

export interface SequenceMismatch {
  series: string
  sequenceCounter: number
  actualMax: number
}

// ============================================================
// Year-End Closing Types (Årsbokslut)
// ============================================================

/**
 * Stable machine codes for year-end readiness blockers. One code per
 * blockers.push site in validateYearEndReadiness: the wizard matches on
 * these to attach remediation links, so codes must never be renamed once
 * shipped. The Swedish message stays the display text.
 */
export type YearEndBlockerCode =
  | 'PERIOD_NOT_FOUND'
  | 'PERIOD_NOT_ENDED'
  | 'PERIOD_ALREADY_CLOSED'
  | 'PERIOD_LOCKED'
  | 'CLOSING_ENTRY_EXISTS'
  | 'DRAFT_ENTRIES'
  | 'DRAFT_CHECK_FAILED'
  | 'UNEXPLAINED_VOUCHER_GAP'
  | 'SEQUENCE_COUNTER_BEHIND'
  | 'TRIAL_BALANCE_UNBALANCED'
  | 'CLASS_9_NOT_ZERO'
  | 'CURRENCY_REVALUATION_ALREADY_EXISTS'
  | 'CONTINUITY_MISMATCH'
  | 'NEXT_PERIOD_HAS_IB'
  | 'NEXT_PERIOD_LOCKED'
  | 'NEXT_PERIOD_IMPORT_UNFINISHED'
  | 'NEXT_PERIOD_NOT_CALENDAR_YEAR'
  | 'NEXT_PERIOD_OVERLAPS'
  | 'NEXT_PERIOD_RESULT_MOVED'
  | 'NEXT_PERIOD_RESULT_CHECK_FAILED'
  | 'KONTANTMETOD_CUTOFF_REQUIRED'
  | 'KONTANTMETOD_CUTOFF_CHECK_FAILED'
  | 'UNBOOKED_TRANSACTIONS'
  | 'UNBOOKED_CHECK_FAILED'
  | 'PRIOR_RESULT_NOT_DISPOSED'
  | 'PRIOR_RESULT_OVER_DISPOSED'
  | 'PRIOR_RESULT_CHECK_FAILED'
  | 'SIE_IMPORT_UNFINISHED'
  | 'VOUCHER_GAP_CHECK_FAILED'
  | 'COMPANY_LOCK_DATE'
  | 'COMPANY_LOCK_DATE_CHECK_FAILED'
  | 'UNDERLAG_FETCH_UNFINISHED'
  | 'UNDERLAG_FETCH_CHECK_FAILED'

export interface YearEndBlocker {
  code: YearEndBlockerCode
  /** Swedish, user-facing: bokslut is a stays-Swedish surface. */
  message: string
  /** UNDERLAG_FETCH_UNFINISHED: the program the underlag come from, by its id. */
  provider?: string
}

export interface YearEndValidation {
  ready: boolean
  /** Blocking errors with stable machine codes. */
  blockers: YearEndBlocker[]
  /** Blocker messages only; mirrors `blockers`. Kept so existing consumers
   *  of the string list (v1 compliance check, MCP tool) stay unchanged. */
  errors: string[]
  warnings: string[]
  draftCount: number
  voucherGaps: VoucherGap[]
  unexplainedGaps: VoucherGap[]
  sequenceMismatches: SequenceMismatch[]
  trialBalanceBalanced: boolean
  /**
   * Bank transactions in the period with no verifikat (untriaged +
   * business-confirmed-but-unbooked). Blocking: lockPeriod refuses to lock
   * over them, so surfacing the count here stops executeYearEndClosing from
   * aborting mid-flow at the lock step. Optional: absent on the early
   * period-not-found return.
   */
  unbookedTransactionCount?: number
  /**
   * The year before while it still takes verifikat, else null (none, closed,
   * locked or behind the company lock date). Its result can still change, so
   * the PRIOR_RESULT_NOT_DISPOSED row points there before it offers the
   * omföring. Optional: absent on the early period-not-found return.
   */
  openPreviousYear?: { id: string; period_start: string; period_end: string } | null
  /**
   * With PRIOR_RESULT_NOT_DISPOSED: the result account does not hold the
   * amount the omföring would move (part of the result was booked straight off
   * it), so the row offers no proposal and the person books the rest by hand.
   */
  priorResultByHand?: boolean
}

export interface YearEndPreview {
  netResult: number
  closingAccount: string
  closingAccountName: string
  closingLines: CreateJournalEntryLineInput[]
  resultAccountSummary: { account_number: string; account_name: string; amount: number }[]
  /** `missingClosingRates`: the currencies the preview could not value, which stop the close until their rate is there. */
  currencyRevaluation:
    | (CurrencyRevaluationPreview & { missingClosingRates: { currency: Currency; date: string }[] })
    | null
  /**
   * True when an aktiebolag is about to close a profit year with no tax
   * account (89xx except 8999) among the accounts being closed. Advisory
   * only, never a blocker: zero tax is legitimate with underskottsavdrag.
   */
  bolagsskattMissing: boolean
  /** Why the year cannot be closed for what it holds outside classes 1-8 (uncarriedBalanceMessage), or null. */
  uncarriedBalance: string | null
  /**
   * The second verifikat the close books: the omföring of the result off the
   * result account in the next period. Null when the form closes straight
   * into equity (enskild firma), when there is no result to move, and inside
   * the close itself (which books it instead).
   */
  resultAppropriation: ResultAppropriationPreview | null
}

/**
 * The year-open omföring av föregående års resultat that executeYearEndClosing
 * books in the next period (step 11), estimated before the close by the same
 * rule (planResultAppropriation). Snake_case like the other preview rows: MCP
 * returns it verbatim.
 */
export interface ResultAppropriationPreview {
  /** The form's result account the result leaves (aktiebolag 2099, ideell förening 2069). */
  from_account: string
  /** Where it is carried (aktiebolag 2098, ideell förening 2068). */
  to_account: string
  /**
   * Estimated, öre-rounded; 0 when skipped. What the result account will
   * carry into the next period (its balance now plus this year's result,
   * balansdagen FX revaluation included) less what a disposition already
   * booked there moved. Later bookings in the year change it.
   */
  amount: number
  /** profit: debit from_account, credit to_account; loss: the reverse. */
  direction: 'profit' | 'loss'
  /** The next period's first day. */
  entry_date: string
  /**
   * Why no omföring will be booked, null when one will: already_disposed =
   * dispositions booked by hand in the next period moved all of it (PostHog
   * PH 108); already_booked = a live omföring is already there.
   */
  skipped_reason: 'already_disposed' | 'already_booked' | null
  /** Verifikat in the next period that already moved part or all of it. */
  disposed_by: string[]
  /**
   * Set when the result account will not hold `amount` there, because
   * something is booked straight against it (a dividend Dr 2099 / Cr 2898):
   * the close then refuses before anything is posted. `on_account` is what the
   * account will hold, positive on the side `direction` gives the result;
   * `booked_directly` is how far that is from `amount`. Null when it holds it.
   */
  mismatch: { on_account: number; booked_directly: number } | null
}

export interface YearEndResult {
  closingEntry: JournalEntry
  nextPeriod: FiscalPeriod
  openingBalanceEntry: JournalEntry
  revaluationEntry: JournalEntry | null
  /**
   * Year-open omföring av föregående års resultat (Dr 2099 / Cr 2098) posted
   * into the new period so 2099 "Årets resultat" starts the year at zero.
   * Aktiebolag only; null for enskild firma or when 2099 carried no balance.
   * The further disposition 2098 → 2091/2898 is the stämma's decision and is
   * intentionally left to a separate step.
   */
  resultAppropriationEntry: JournalEntry | null
  /**
   * True when the year-open omföring (2099 → 2098) was attempted but threw.
   * The close + IB are already valid and immutable, so the failure is
   * non-fatal to the year-end itself, but it leaves 2099 carrying the prior
   * result into the new period, which is non-compliant. Surfaced so the UI can
   * alert the user (and an alertable log line fires server-side); the
   * retroactive catch-up script (scripts/repair-result-appropriation.ts) then
   * posts the missing omföring. False on success or when there was nothing to do.
   */
  resultAppropriationFailed: boolean
  /**
   * IB/UB reconciliation per balance sheet account, computed after the
   * opening balances are posted. Surfaced to the UI's ResultStep so the
   * user can verify continuity before navigating away. Always within
   * ORE_TOLERANCE, otherwise executeYearEndClosing would have thrown.
   */
  continuity?: ContinuityCheckResult
}

// ============================================================
// Asset Register Types (Anläggningsregister)
// ============================================================

export type AssetCategory =
  | 'immaterial'
  | 'building'
  /** Mark: never depreciated (unlimited useful life, K2 10.29, K3 17.4);
   *  useful_life_months is 0. */
  | 'land'
  | 'land_improvement'
  /** Förbättringsutgifter på annans fastighet: BAS 1120/1129, depreciated on 7840. */
  | 'leasehold_improvement'
  | 'machinery'
  | 'equipment'
  | 'vehicle'
  | 'computer'
  | 'other_tangible'

/** Read type includes historical per-asset tax-method values retained on
 *  disposed rows. New and active assets may only be written as linear. */
export type DepreciationMethod =
  | 'linear'
  | 'declining_balance_30'
  | 'declining_balance_20'
  | 'restvardesavskrivning_25'

export type WritableDepreciationMethod = 'linear'
export type AssetDisposalType = 'sale' | 'scrap' | 'business_transfer'
/**
 * How the asset came onto the books: bought, taken over in a rörelseförvärv
 * (inkråmsförvärv) or a fusion, or moved in from another balance sheet post
 * (varulager, pågående nyanläggningar). The note on anläggningstillgångar
 * (ÅRL 5 kap. 8 §) shows each on its own row.
 */
export type AssetAcquisitionType = 'purchase' | 'business_acquisition' | 'merger' | 'reclassification'
export type AssetJamkningDirection = 'increase' | 'decrease' | 'none' | 'transferred'

/**
 * K3 component as callers write it (BFNAR 2012:1 17.4: komponentavskrivning):
 * the create and update input of a component, and the read-only projection
 * on `Asset.k3_components`. The register itself is `AssetComponent`
 * (public.asset_components); the projection lists its active rows with
 * their `component_id`.
 *
 * Validation (lib/bokslut/assets/k3-components.ts): costs sum to the asset's
 * acquisition cost, cost > 0, a positive whole number of months or null for
 * a component that is not depreciated (mark, K3 17.13), salvage value between
 * 0 and the cost, an opening amount with its date.
 */
export interface K3Component {
  /** Set on an existing component (update input, projection). */
  component_id?: string
  name: string
  cost: number
  /** null: not depreciated (mark has an unlimited useful life, K3 17.13). */
  useful_life_months: number | null
  salvage_value?: number
  /** Defaults to the asset's acquisition date. */
  acquisition_date?: string | null
  /** K3 17.18: when the component can be used. Defaults to its acquisition date. */
  depreciation_start_date?: string | null
  /** Accumulated depreciation before the component's history in Accounted. */
  opening_accumulated_depreciation?: number
  opening_depreciation_date?: string | null
}

/**
 * One row of public.asset_components: a component of a fixed asset with its
 * own plan and history (K3 17.4-17.5A, 17.13, 17.18, 17.21A). NUMERIC
 * columns arrive as strings from PostgREST.
 */
export interface AssetComponent {
  id: string
  user_id: string
  company_id: string
  asset_id: string
  name: string
  cost: number | string
  useful_life_months: number | null
  salvage_value: number | string
  acquisition_date: string
  depreciation_start_date: string | null
  opening_accumulated_depreciation: number | string
  opening_depreciation_date: string | null
  replaces_component_id: string | null
  derecognised_at: string | null
  derecognition_journal_entry_id: string | null
  derecognition_depreciation: number | string
  sort_order: number
  created_at: string
  updated_at: string
}

/**
 * One row of public.asset_value_adjustments: a posted nedskrivning or its
 * reversal (ÅRL 4:5, K3 27), per component for a component asset. It counts
 * while its voucher is posted; `journal_entry.status` is embedded by the
 * asset reads so a storno ('reversed') takes it out. NUMERIC columns arrive
 * as strings from PostgREST.
 */
export interface AssetValueAdjustment {
  id: string
  asset_id: string
  component_id: string | null
  kind: 'impairment' | 'impairment_reversal'
  /** The balansdag the recoverable amount was assessed on. */
  adjustment_date: string
  fiscal_period_id: string
  amount: number | string
  recoverable_amount: number | string | null
  reason: string
  expense_account: string
  accumulated_account: string
  journal_entry_id: string
  journal_entry?: { status: JournalEntryStatus } | null
  created_at: string
}

export interface Asset {
  id: string
  user_id: string
  company_id: string
  name: string
  category: AssetCategory
  acquisition_date: string
  acquisition_cost: number
  salvage_value: number
  /** 0 for land (category 'land'): not depreciated. */
  useful_life_months: number
  /** K3 17.18: the day depreciation starts (the asset can be used). Null:
   *  the acquisition date. Optional so rows read before the column existed
   *  stay valid. */
  depreciation_start_date?: string | null
  /** IL 19 kap. 5 § / 20 kap. 5 §: tax depreciation in percent a year of a
   *  building or markanläggning; null when no tax plan is stated. */
  tax_depreciation_rate?: number | string | null
  /** The day the tax plan starts; null: the acquisition date. */
  tax_depreciation_from?: string | null
  /** IL 19 kap. 5 a §: primäravdrag on a newly built hyreshus. */
  tax_primary_allowance?: boolean
  /** Set by the database when the tax plan is stated: the plan applies to
   *  fiscal years starting on or after it, never to a year already closed
   *  or locked, so a declared INK2 never moves. */
  tax_plan_applies_from?: string | null
  /** The company's own development capitalised under the K3
   *  aktiveringsmodell (18.7), on 101x: what the fond för
   *  utvecklingsutgifter follows (ÅRL 4 kap. 2 §). False for a purchased
   *  intangible, wherever it sits. */
  own_development?: boolean
  depreciation_method: DepreciationMethod
  bas_asset_account: string
  bas_accumulated_account: string
  bas_expense_account: string
  /** Deprecated legacy field. New tax depreciation is pooled per fiscal
   *  period and ordinary per-asset depreciation is linear. */
  restvarde_target: number | null
  /** How the asset came onto the books. Absent on rows read before the
   *  column existed: a purchase. */
  acquisition_type?: AssetAcquisitionType
  disposed_at: string | null
  disposed_proceeds: number | null
  /** How the asset left the register. Null for legacy disposal records. */
  disposal_type?: AssetDisposalType | null
  /** Posted voucher that atomically completed the disposal. */
  disposal_journal_entry_id?: string | null
  /** Output VAT on disposal proceeds (ML 3 kap 3 § / 7 kap 3 §). Defaults to
   *  0: only nonzero when the sale was momspliktig. The VAT account
   *  (2611/2621/2631) is derived from disposed_vat_treatment. */
  disposed_proceeds_vat: number
  /** VAT treatment applied to disposal proceeds. Null for legacy disposals
   *  without VAT data. Constrained by DB CHECK to the same enum as
   *  VatTreatment. */
  disposed_vat_treatment: VatTreatment | null
  /** Absolute input VAT adjustment under ML (2023:200), chapter 15. */
  jamkning_amount: number
  /** Remaining months in the korrigeringstid at disposal date. Audit
   *  metadata only: the booking sits on the journal entry. */
  jamkning_remaining_months: number | null
  /** Total korrigeringstid in months: 60 (lös egendom) or 120 (fastighet /
   *  markanläggning). Audit metadata. */
  jamkning_total_months: number | null
  /** Original input VAT that was deducted at acquisition. Audit metadata
   *  the user supplies (or the system derives from the supplier invoice). */
  jamkning_original_input_vat: number | null
  /** Current-law adjustment metadata. Old month fields remain for legacy rows. */
  jamkning_direction?: AssetJamkningDirection | null
  jamkning_remaining_years?: number | null
  jamkning_total_years?: number | null
  jamkning_original_deduction_percent?: number | null
  jamkning_new_deduction_percent?: number | null
  /** Read-only projection of the active components (component_id, name,
   *  cost, life, salvage), kept by a database trigger. Null for an asset
   *  without components. Write components through the register
   *  (asset_components), never this column. */
  k3_components: K3Component[] | null
  /** The component register rows, embedded by listAssets/getAsset
   *  (components:asset_components(*)), derecognised ones included. Absent
   *  when a caller selected only the asset row. */
  components?: AssetComponent[]
  /** Posted nedskrivningar and reversals, embedded by listAssets/getAsset
   *  (value_adjustments:asset_value_adjustments(...)). Absent when a caller
   *  selected only the asset row. */
  value_adjustments?: AssetValueAdjustment[]
  /** Ackumulerad avskrivning booked before the asset entered Accounted (a
   *  previous system), stated per `opening_depreciation_date`. Never posted
   *  by Accounted: the amount is already in the imported 12x9 balance. The
   *  engine counts it as depreciation on the books through that date and
   *  plans the rest from there. 0 with a null date for assets bought while
   *  on Accounted. NUMERIC arrives as a string from PostgREST. Optional on
   *  the type so rows read before the column existed stay valid. */
  opening_accumulated_depreciation?: number | string | null
  opening_depreciation_date?: string | null
  /** Building: the property designation and the latest taxeringsvärde
   *  (Bolaget, lib/bokslut/assets/identification.ts). Optional on the type
   *  so rows read before the columns existed stay valid. */
  fastighetsbeteckning?: string | null
  taxeringsvarde?: number | string | null
  /** Vehicle: the registration number and the bilförmån it is used for. */
  registration_number?: string | null
  employee_benefit_id?: string | null
  notes: string | null
  created_at: string
  updated_at: string
}

// ============================================================
// IB/UB Continuity Check Types (Avstämning ingående/utgående balans)
// ============================================================

export interface ContinuityDiscrepancy {
  account_number: string
  account_name: string
  previous_ub_net: number
  current_ib_net: number
  difference: number
}

export interface ContinuityCheckResult {
  valid: boolean
  period_name: string
  previous_period_name: string | null
  discrepancies: ContinuityDiscrepancy[]
  checked_accounts: number
}

// ============================================================
// Currency Revaluation Types (Omvärdering utländsk valuta)
// ============================================================

export interface RevaluationItem {
  /**
   * receivable: an open invoice (1510), payable: an open supplier invoice
   * (2440), both against 3960/7960. cash_account: a bank account kept in the
   * currency (19xx) against 8331/8336; source_id is the cash account, and
   * original_rate the average rate its kronor stand at.
   */
  type: 'receivable' | 'payable' | 'cash_account'
  source_id: string
  reference: string
  currency: Currency
  amount_in_currency: number
  original_rate: number
  closing_rate: number
  original_sek: number
  closing_sek: number
  difference_sek: number
}

export interface CurrencyRevaluationPreview {
  items: RevaluationItem[]
  lines: CreateJournalEntryLineInput[]
  closingRates: Record<string, number>
  totalGain: number
  totalLoss: number
  netEffect: number
}

export interface CurrencyRevaluationResult {
  entry: JournalEntry
  preview: CurrencyRevaluationPreview
}

// ============================================================
// Invoice Reminder Types (Betalningspåminnelser)
// ============================================================

// Response type from customer action
export type ReminderResponseType = 'marked_paid' | 'disputed' | 'will_pay'

// Invoice reminder record
export interface InvoiceReminder {
  id: string
  invoice_id: string
  user_id: string
  company_id: string
  reminder_level: 1 | 2 | 3
  /** Null until the provider accepted the reminder. */
  sent_at: string | null
  email_to: string
  response_type: ReminderResponseType | null
  response_at: string | null
  /** The customer's note with the answer (answer page), at most 1000 characters. */
  response_note: string | null
  /** The day the customer said they pay by (YYYY-MM-DD); set exactly with response_type will_pay. */
  promised_on?: string | null
  action_token: string
  action_token_used: boolean
  created_at: string
  // Dröjsmålsränta + lagstadgad påminnelseavgift (Räntelagen §6, Lag 1981:739)
  interest_amount: number
  interest_rate: number | null
  interest_from_date: string | null
  interest_days: number | null
  reminder_fee: number
  fee_journal_entry_id: string | null
  // The sender's ledger (migration 20261026233000): reserved before the send,
  // then sent or failed; the provider's id finds it again on a bounce.
  status: 'reserved' | 'sent' | 'failed'
  channel: 'email'
  /** approved, automatic or manual; null on the old sender's rows. */
  mode: 'approved' | 'automatic' | 'manual' | null
  subject: string | null
  provider: string | null
  provider_message_id: string | null
  provider_status: InvoiceDeliveryProviderStatus | null
  provider_status_at: string | null
  provider_status_detail: string | null
  error_code: string | null
  failed_at: string | null
}

// ============================================================
// Transaction Ingestion Types (re-exported for extension use)
// ============================================================

/** Normalized transaction input for the generic ingestion pipeline */
export interface RawTransaction {
  date: string
  description: string
  amount: number
  currency: string
  external_id: string
  mcc_code?: number | null
  merchant_name?: string | null
  reference?: string | null
  bank_connection_id?: string | null
  import_source?: string
  /**
   * Counterparty IBAN from PSD2 (creditor for outflows, debtor for inflows).
   * Used by the own-account transfer detector: when this matches another
   * cash_accounts row for the same company, both legs auto-book as a transfer.
   */
  counterparty_iban?: string | null
  /**
   * Bankgiro / Plusgiro / BBAN fallback when no IBAN is available (typical
   * for Swedish domestic transfers). Kept distinct from IBAN so matching
   * doesn't accidentally collide BG numbers with IBAN strings.
   */
  counterparty_account?: string | null
  /**
   * Payment rail the source already knows structurally (e.g. the Stripe feed's
   * balance-transaction type). Beats every ingest-side heuristic; leave unset
   * to let classifyTransactionMethod() derive it from codes/description/MCC.
   */
  transaction_method?: TransactionMethod | null
  /** ISO 20022 bank transaction code from PSD2, verbatim (e.g. PMNT-CCRD-POSD). */
  bank_transaction_code?: string | null
  /** ASPSP-proprietary transaction code from PSD2, verbatim. */
  proprietary_bank_transaction_code?: string | null
  /** Value date as the bank reports it; `date` stays the booking date. */
  value_date?: string | null
  /** End-to-end id the paying side sent (settles a bank payment order). */
  end_to_end_id?: string | null
  /** The bank's or aggregator's own id for the row. Traceability only, never a dedupe key. */
  provider_transaction_id?: string | null
  /**
   * The feed titled this row "Okänd transaktion" (FALLBACK_DESCRIPTION) before
   * it took the title from the bank's structured remittance, so a copy stored
   * earlier keeps the placeholder as its original description. Dedup reads
   * such a copy by the remittance stored beside it (storedDedupText), and lets
   * the row pair with a copy stored before the bank sent the remittance when
   * no stored row carries its own text (bridgesFormerPlaceholder). Never stored.
   */
  was_placeholder_titled?: boolean
  /** The archived raw bank response (document_attachments) this row arrived in. */
  raw_document_id?: string | null
  /** The counterparty's organisationsnummer, digits only, when the bank's enrichment names it. */
  counterparty_org_number?: string | null
  /**
   * The buyer's countries on a sale, as the source states them (the Stripe
   * feed's charge): the billing address's and the card's, ISO 3166-1
   * alpha-2. Kept apart, never one folded into the other: they can differ.
   */
  billing_country?: string | null
  card_country?: string | null
  /**
   * A row of a sale Stripe made as the seller to the end customer (Stripe
   * Managed Payments), as the sale's PaymentIntent states it. Only the
   * Stripe feed sets it.
   */
  stripe_managed_payments?: boolean
  /** The amount in the currency the payment was made in, when that differs from the account currency. */
  instructed_amount?: number | null
  /** The currency of instructed_amount. */
  instructed_currency?: string | null
  /**
   * The bank's rate from instructed_currency into the account currency. Stored
   * on a SEK account only (the row's own amount is already SEK); a
   * foreign-currency account keeps the Riksbanken SEK rate ingest fetches,
   * which is what transactions.exchange_rate means there.
   */
  exchange_rate?: number | null
  /** The account balance after this row, when the bank reports it (never for a personal account). */
  balance_after?: number | null
  /** The bank's isEnriched flag: the row has been through its daily enrichment. Null when the bank sends none. */
  is_enriched?: boolean | null
  /**
   * The Bankgirot split behind this row (Open Payments only): one part per
   * payer of a deposit or payee of a payout, in the bank's order. Stored in
   * bank_transaction_parts beside the row; never changes the row's own
   * amount, date or text. Null or absent when the bank sent no split.
   */
  parts?: BankTransactionPartInput[] | null
}

/**
 * One part of a Bankgirot split as the bank feed delivers it (the shape of
 * @accounted/connect-contract's bankTransactionPartSchema).
 */
export interface BankTransactionPartInput {
  /** Signed like the parent: a deposit's parts are positive. */
  amount: number
  currency: string
  /** debtorName on a deposit, creditorName on a payout. */
  counterparty_name: string | null
  /** Digits only (10-digit organisationsnummer; a 12-digit form drops the 16 prefix). */
  counterparty_org_number: string | null
  /** Bankgiro, plusgiro, BBAN or IBAN, as the bank gives it. */
  counterparty_account: string | null
  /** The structured reference (OCR first), when the part carries one. */
  reference: string | null
  /** referredDocumentInformation[].number, deduped; [] when none. */
  invoice_numbers: string[]
  /** The unstructured remittance information, joined. */
  message: string | null
  /** The alias row's transactionId or entryReference at the bank. */
  provider_part_id: string | null
}

/** Why ingest suggested an invoice for a part (bank_transaction_parts.suggestion_reason). */
export type BankTransactionPartSuggestionReason = 'ocr_exact' | 'invoice_number' | 'amount_only'

/** A stored part of a Bankgirot split (bank_transaction_parts). */
export interface BankTransactionPart extends BankTransactionPartInput {
  id: string
  company_id: string
  transaction_id: string
  /** The bank's order, from 1. */
  seq: number
  suggested_invoice_id: string | null
  suggested_supplier_invoice_id: string | null
  suggestion_reason: BankTransactionPartSuggestionReason | null
  created_at: string
  updated_at: string
}

/** Internal bank-fetch context. Its token is revalidated within each database write. */
export interface BankIngestRoute {
  connectionId: string
  sessionId: string
  accountUid: string
  cashAccountId: string
  ledgerAccount: string
  currency: string
  token: string
  /** The service that reaches the bank (bank_connections.aggregator); absent from routes resolved before 20261012120000. */
  aggregator?: 'enable_banking' | 'open_payments'
  /** The bank an Open Payments consent is bound to; null for Enable Banking. */
  bic?: string | null
}

/** Options for the transaction ingestion pipeline */
export interface IngestOptions {
  /** Required by the PSD2 extension; manual and file imports do not provide this. */
  bankRoute?: BankIngestRoute
  /** Skip auto-categorization (mapping engine + journal entry creation).
   * Reconciliation and invoice matching still run.
   * Used when SIE-imported entries overlap the sync date range
   * to prevent double-booking. */
  skipAutoCategorization?: boolean
  /** Override the default settlement account (1930) for bank transactions.
   * Used when importing to a secondary bank account (e.g., 1931). */
  settlementAccount?: string
  /**
   * The cash account the caller read `settlementAccount` from. When the number
   * no longer names that account (it was moved to another number since the
   * read), the batch is refused before a row is stored, instead of binding
   * the rows to no account; the caller reads the account again and retries.
   * The Stripe feed, whose balance can be moved between its reads.
   */
  settlementCashAccountId?: string
  /** Only INSERT transactions + dedup. Skip reconciliation, invoice matching,
   * supplier matching, and auto-categorization. For viewer imports. */
  rawInsertOnly?: boolean
  /** The bank_file_imports batch id to stamp on every inserted row
   * (transactions.bank_file_import_id). Set by the bank-file import paths
   * so "undo this import" can scope its bulk delete to exactly this batch.
   * Omitted by every other caller (PSD2 sync, MCP): those rows stay NULL. */
  bankFileImportId?: string
  /**
   * The feed states that every external_id in this batch is the source's own
   * per-booking reference: the same booking always arrives under the same id
   * (across re-fetches and sessions), and a different id is a different
   * booking.
   *
   * With that statement the content bridge never lets a stored row of the
   * SAME feed (same import_source, same bank connection) absorb an incoming
   * row that carries another id: two identical fees on one day with two bank
   * references are two movements. Everything the ids cannot speak to still
   * dedups on content and count: a bank file followed by the feed, a switch
   * to another provider, a booked hand-entered row, a stored row without an
   * id.
   *
   * Never set it for ids derived from content or position (CSV row hashes,
   * the buildStableExternalIds occurrence index): those can change for the
   * same booking, and the bridge is what catches that. The rows must carry an
   * import-feed import_source: it is the id namespace, so a new provider or a
   * new id scheme takes a new label.
   */
  stableExternalIds?: boolean
  /**
   * The feed's reading of a bank text it lists as booked but does not take
   * as booked: a Nordea card hold (crm#2076, isNordeaCardHold). The feed
   * leaves such rows out of the batch. One stored before it did, by this feed
   * or the other one, ignored or not, still holds its occurrence index.
   * Re-keying never gives it an incoming row (reconcileStableExternalIds) and
   * it is no cross-channel mirror twin (decideIngestRow), so a purchase booked
   * on its day for its amount takes a fresh id instead of being skipped as its
   * duplicate. Read from the stored row's original_description.
   */
  isNotBooked?: (text: string) => boolean
  /**
   * The session's own client writes the rows (the dashboard's bank-file
   * import), so the session's active company decides where it may write, and
   * a switch in another tab moves it mid-batch. A row the database then
   * refuses for the session, not the row (refusedByCompanyContext), stops the
   * batch: every row left would be refused the same way. The rows from that
   * one on are neither imported nor errors (rows_left_at_company_switch).
   * Unset for a service-role or API-key client, which has no active company.
   */
  stopAtCompanySwitch?: boolean
}

/**
 * Why the ingest pipeline did not insert a row.
 * - `external_id_match`: the row's external_id is already stored (exact key).
 * - `content_match_booked`: a stored BOOKED row stands for the same movement
 *   by content (same date, amount, currency and account, and a bridging
 *   description or a count-symmetric mirror).
 * - `content_match_unbooked`: the same, against a stored UNBOOKED row from an
 *   import feed.
 */
export type IngestSkipReason = 'external_id_match' | 'content_match_booked' | 'content_match_unbooked'

/** One incoming row the pipeline skipped as already stored, and what it matched. */
export interface IngestSkippedRow {
  /** The external_id the caller sent for the row. */
  external_id: string
  reason: IngestSkipReason
  /** external_id of the stored row that stands for it; null when that row has none. */
  matched_external_id: string | null
  /** id of the stored row; null when it is not known (an id stored by a concurrent writer). */
  matched_transaction_id: string | null
}

/** Result of the transaction ingestion pipeline */
export interface IngestResult {
  imported: number
  /** Rows skipped as already stored: the length of `skipped`, the sum of `duplicates_by_reason`. */
  duplicates: number
  /**
   * `duplicates` split by reason, so a content match (a judgement call) is
   * never mistaken for an exact external_id match.
   */
  duplicates_by_reason?: Record<IngestSkipReason, number>
  /** Every skipped row, in input order, with the stored row it matched. */
  skipped?: IngestSkippedRow[]
  reconciled: number
  auto_categorized: number
  auto_matched_invoices: number
  errors: number
  transaction_ids: string[]
  /**
   * Stored rows an Open Payments re-read updated with richer data (a
   * reference, a payer, an organisationsnummer, the enriched flag) instead of
   * only skipping them as duplicates. Optional: only that feed produces it.
   */
  enriched_updated?: number
  /**
   * Income rows booked against their customer invoice on arrival, without a
   * person (company_settings.auto_book_customer_payments; a deposit's split
   * counts once). Counted in auto_matched_invoices too. Omitted when none.
   */
  auto_booked_payments?: number
  /**
   * Bank-feed rows set aside because their currency is not the bank account's
   * (IngestOptions.bankRoute), counted per currency code. Not imported, not
   * duplicates and not errors: the rest of the batch goes in. Omitted when
   * every row matched.
   */
  other_currency?: Record<string, number>
  /** First insert error encountered, surfaced for debugging. Optional. */
  first_error?: { message: string; code?: string | null; details?: string | null; hint?: string | null }
  /**
   * The rows not tried because the batch stopped where the session could no
   * longer write in the company (IngestOptions.stopAtCompanySwitch), the
   * refused row included. Omitted when the batch ran to its end.
   */
  rows_left_at_company_switch?: number
}

// ── Webshop orders (Orders page; synced by the woocommerce/shopify/nyehandel/zettle extensions, read from a Kustom settlement file, sent over the API) ──

/** 'api': rows a merchant's own system sends (operation webshop-orders.import). */
export type WebshopPlatform = 'woocommerce' | 'shopify' | 'nyehandel' | 'zettle' | 'kustom' | 'api'
export type WebshopOrderRowType = 'order' | 'refund'

/** One VAT rate bucket of an order, in the order's currency. */
export interface WebshopVatBreakdownLine {
  /** Percent as a number (25, 12, 6, 0). */
  rate: number
  net: number
  tax: number
}

/** One order line, in the order's currency. */
export interface WebshopOrderLineItem {
  name: string
  quantity: number
  total: number
  total_tax: number
  /** Percent; null when the rate could not be resolved from tax_lines. */
  vat_rate: number | null
}

/** Row shape of public.webshop_orders. */
export interface WebshopOrder {
  id: string
  company_id: string
  user_id: string
  platform: WebshopPlatform
  /** Normalized store host(+path); the identity frozen into external_id. */
  store_scope: string
  store_label: string | null
  /** Soft pointer to the platform's *_connections row (no FK). */
  connection_id: string | null
  row_type: WebshopOrderRowType
  parent_order_id: string | null
  /**
   * Frozen feed scheme: woo_{scope}_order_{id} / woo_{scope}_refund_{id};
   * nyehandel_{identifier}_order_{id} / nyehandel_{identifier}_refund_{id};
   * api_{store_key}_order_{order_id} / api_{store_key}_refund_{refund_id}.
   */
  external_id: string
  platform_order_id: string
  order_number: string
  /**
   * Raw platform status (pending/processing/completed/refunded/...);
   * 'cancelled' when the store cancelled the order (WooCommerce's own status,
   * Shopify's cancelledAt, Nyehandel's canceled).
   */
  status: string
  is_paid: boolean
  order_date: string
  paid_date: string | null
  currency: string
  /** Gross incl. tax and shipping; negative on refund rows. */
  total: number
  total_tax: number
  /** Null until the FX rate resolves; booking is blocked while null. */
  total_sek: number | null
  exchange_rate: number | null
  vat_breakdown: WebshopVatBreakdownLine[]
  line_items: WebshopOrderLineItem[]
  customer_name: string | null
  customer_company: string | null
  customer_email: string | null
  /** Best effort; must be user-confirmed before use in legal fields. */
  customer_orgnr: string | null
  /**
   * Order country, ISO 3166-1 alpha-2; drives the country rules, the OSS
   * underlag, the export/EU 0%-sale hint and the bulk-book rate-0 guard.
   * Shopify, WooCommerce and Nyehandel store the country the sale is taxed in
   * (taxedCountryOf): the SHIPPING (destination) country, or the billing
   * country for an order with nothing to ship (Shopify, Nyehandel) or without a
   * shipping line (WooCommerce), null for a local pickup or when the store
   * withholds addresses. WooCommerce rows synced before the sync read the
   * shipping address hold the BILLING country (customer_country_taxed false).
   * An api row holds the taxed country its sender stated (taxed_country).
   */
  customer_country: string | null
  /**
   * WooCommerce: true when customer_country is the country the sale is taxed
   * in, read with the shipping address. False on rows synced before (their
   * customer_country is the billing country) until the sync reads the order
   * again. True on every Nyehandel row, and on every api row: its sender
   * states the taxed country. False on the other platforms' rows. The country
   * rules key on a WooCommerce, Nyehandel or api row only when true
   * (carriesTaxedCountry); a Shopify row always holds the taxed country.
   */
  customer_country_taxed: boolean
  /**
   * The billing address country the store sent, beside the address lines
   * below (WooCommerce, Nyehandel and api order rows; null on the other platforms'
   * rows, on refund rows and on rows synced before it was stored).
   */
  customer_address_country: string | null
  /**
   * The billing address the store sent with the order, on WooCommerce,
   * Nyehandel and api order rows (null on the other platforms' rows and on refund rows). A
   * customer that the create-invoice route creates from the order gets it.
   */
  customer_address_line1: string | null
  customer_address_line2: string | null
  customer_postal_code: string | null
  customer_city: string | null
  /**
   * The buyer's EU VAT number from the store's checkout, on WooCommerce,
   * Nyehandel and api order rows (null on the other platforms' rows, on refund rows and on
   * rows synced before it was stored). A customer that the create-invoice
   * route creates from the order gets it when VIES confirms it
   * (orderBuyerVatNumber), and one already in the register without a number
   * when the call asks for it (orderVatNumberForCard).
   */
  customer_vat_number: string | null
  /**
   * Shopify, WooCommerce, Nyehandel and api: true when the store reported that no
   * line of the order needs shipping (digital products, services), on the
   * order row and its refund rows; a refund of a booked order keeps the
   * answer the order was booked with. WooCommerce reports it of downloadable
   * products only. The country rules then book a sale abroad as services
   * (country-routing.ts). False when a line ships, when that is not known,
   * and for every other platform.
   */
  ships_nothing: boolean
  /**
   * Shopify and Nyehandel: true when the store reported that every line of the order needs
   * shipping (goods only), on the order row and its refund rows. False when a
   * line does not ship, when that is not known (a row stored before the
   * column included), and for every other platform. Goods or services is read
   * through orderSupplyOf (country-routing.ts), which says neither when both
   * flags are false.
   */
  ships_everything: boolean
  payment_method: string | null
  payment_method_title: string | null
  gateway_reference: string | null
  /** Order rows: informational sum of refunds seen so far. */
  refunded_total: number
  journal_entry_id: string | null
  invoice_id: string | null
  /** Same money event already imported by the legacy transactions feed. */
  legacy_transaction_id: string | null
  /** Financial delta arrived from the store after booking froze this row. */
  remote_changed_after_freeze: boolean
  /** User marked the row as booked/handled outside the integration. */
  manually_booked_at: string | null
  manually_booked_by: string | null
  /** Optional informational reference to the existing verifikat. */
  manually_booked_journal_entry_id: string | null
  /**
   * The manual mark voids the row (makulerad): the store cancelled the order
   * and nothing is booked. False when the mark says it was booked outside.
   */
  manually_voided: boolean
  /**
   * When the open row was hidden, by a person (Dölj) or by its store's
   * setting (hidden_by_payment_method): it leaves the to-book set without
   * being booked or marked, and Visa igen clears it. Null while shown.
   */
  hidden_at: string | null
  hidden_by: string | null
  /**
   * The row is hidden because its store sets the payment method to Bokförs
   * inte här (mode 'not_booked'), not because a person hid it: turning the
   * setting off shows it again. Kept by the database
   * (webshop_order_follow_payment_method).
   */
  hidden_by_payment_method: boolean
  created_at: string
  updated_at: string
}

/**
 * One part of a payment provider's payout, signed toward the payout: a sale
 * or a release adds to it; a return, reversal, fee, fee VAT or holdback takes
 * from it; an adjustment goes either way (lib/webshop-orders/payouts.ts).
 */
export type WebshopPayoutLineKind =
  | 'sale'
  | 'return'
  | 'reversal'
  | 'fee'
  | 'fee_vat'
  | 'holdback'
  | 'release'
  | 'adjustment'

export interface WebshopPayoutLine {
  kind: WebshopPayoutLineKind
  amount: number
}

/**
 * The payment providers whose payouts a payment feed may store
 * (lib/webshop-orders/payment-feeds): the provider's slug is the payout's
 * platform. The one list; the platform CHECK of webshop_payouts holds each.
 */
export const PAYMENT_FEED_PAYOUT_PLATFORMS = ['kustom', 'klarna', 'svea', 'nexi', 'sumup', 'walley', 'qliro'] as const
export type PaymentFeedPayoutPlatform = (typeof PAYMENT_FEED_PAYOUT_PLATFORMS)[number]

/** Every platform a stored payout carries: a store platform with payouts of its own, or a payment feed's provider. */
export type WebshopPayoutPlatform = Extract<WebshopPlatform, 'kustom' | 'shopify'> | PaymentFeedPayoutPlatform

/** Row shape of public.webshop_payouts. */
export interface WebshopPayout {
  id: string
  company_id: string
  user_id: string | null
  platform: WebshopPayoutPlatform
  store_scope: string
  external_id: string
  reference: string | null
  payout_date: string
  currency: string
  /** What the provider pays to the bank: the sum of `lines`. Shopify's is stored from the day it is scheduled. */
  amount: number
  lines: WebshopPayoutLine[]
  /** The bank row whose booking claimed the payout. */
  transaction_id: string | null
  /** The verifikat that booked it. */
  journal_entry_id: string | null
  created_at: string
  updated_at: string
}

/**
 * Per-payment-method booking policy in webshop_store_settings. A 'book'
 * policy may name the verifikationsserie (one letter A-Z) its orders' Bokför
 * and its kontantfakturor are numbered in; without one they take the
 * company's series for their source type. 'not_booked' (Bokförs inte här) says
 * the method's orders are booked some other way, such as a till's daily Z
 * report: the database hides its open and its new orders, never a refund of
 * an order booked here, and shows those again when the policy changes.
 */
export type WebshopPaymentMethodPolicy =
  | { mode: 'book'; account: string; voucher_series?: string | null }
  | { mode: 'invoice' }
  | { mode: 'not_booked' }

/**
 * Where an order shipped outside Sweden books, per destination country in
 * webshop_store_settings.country_account_rules (lib/webshop-orders/
 * country-routing.ts). `country` is an ISO 3166-1 alpha-2 code, or 'EU' /
 * 'NON_EU' for every other country in or outside the EU. `vat_rate` is a
 * percentage; null covers every rate that carries VAT (a 0 % bucket needs its
 * own rule). 'accounts' books the bucket's net and VAT on the given accounts;
 * 'swedish' books it like a Swedish sale (EU sales taxed in Sweden, below the
 * distance-selling threshold): output VAT on the Swedish account for the
 * rate, and the net on `revenue_account` when set (a ruta 05 account with the
 * rule's rate), else on the default Swedish sales account for the rate.
 */
export type WebshopCountryAccountRule =
  | {
      country: string
      vat_rate: number | null
      mode: 'accounts'
      revenue_account: string
      vat_account: string | null
    }
  | { country: string; vat_rate: number | null; mode: 'swedish'; revenue_account?: string | null }

/** Row shape of public.webshop_store_settings. */
export interface WebshopStoreSettings {
  id: string
  company_id: string
  user_id: string
  platform: WebshopPlatform
  store_scope: string
  payment_method_account_map: Record<string, WebshopPaymentMethodPolicy>
  country_account_rules: WebshopCountryAccountRule[]
  created_at: string
  updated_at: string
}

// ── Invoice extraction (used by invoice-inbox extension and core utils) ──

export type ExtractedDocumentKind =
  | 'receipt'
  | 'supplier_invoice'
  | 'credit_note'
  | 'government_letter'
  | 'other'
/**
 * What a document is within its kind, read by the inflow sorter
 * (lib/intake/sorter.ts): a supplier invoice is an invoice, a reminder of one
 * or a copy of one; a receipt is a receipt or the confirmation of an order or
 * a booking; a government letter or another document is a notice or a letter.
 */
export const EXTRACTED_DOCUMENT_ROLES = [
  'invoice',
  'reminder',
  'copy',
  'receipt',
  'order_confirmation',
  'booking_confirmation',
  'notice',
  'letter',
] as const
export type ExtractedDocumentRole = (typeof EXTRACTED_DOCUMENT_ROLES)[number]
export type ExtractedPaymentMethod = 'card' | 'swish' | 'cash' | 'invoice' | 'other'
export type ExtractedMerchantCategory =
  | 'restaurant'
  | 'cafe'
  | 'taxi'
  | 'parking'
  | 'fuel'
  | 'grocery'
  | 'hotel'
  | 'other'
export type ExtractedLegibility = 'good' | 'partial' | 'unreadable'

export interface InvoiceExtractionResult {
  // Classification fields (2026-08): optional because extractions stored
  // before they existed lack them. They route UI emphasis and clarifying
  // questions only: never bookings.
  documentKind?: ExtractedDocumentKind | null
  // Refines documentKind (a reminder, a copy, an order confirmation, a
  // notice). Optional and additive: no reader asks the model for it yet, and
  // the sorter infers what it can when it is absent.
  documentRole?: ExtractedDocumentRole | null
  merchantCategory?: ExtractedMerchantCategory | null
  legibility?: ExtractedLegibility | null
  purchaseTime?: string | null
  payment?: { method: ExtractedPaymentMethod | null; cardLast4: string | null } | null
  supplier: {
    name: string | null
    orgNumber: string | null
    vatNumber: string | null
    address: string | null
    bankgiro: string | null
    plusgiro: string | null
    /** Payment details for a foreign supplier; read since 2026-09 so a betalfil can carry it. */
    iban?: string | null
    bic?: string | null
  }
  invoice: {
    invoiceNumber: string | null
    invoiceDate: string | null
    dueDate: string | null
    paymentReference: string | null
    currency: string
    // Service/coverage window the invoice charges for: drives the
    // periodisering prefill. Optional: extractions from before the field
    // existed lack it.
    servicePeriodStart?: string | null
    servicePeriodEnd?: string | null
    // On a credit note: the number of the invoice it credits (ML 17 kap
    // 22 § requires the reference). Optional: older readings lack it.
    creditedInvoiceNumber?: string | null
    // The buyer's own purchase order number, when the document says it is the
    // buyer's (EN 16931 BT-13): what matches the invoice to a purchase. Never
    // the seller's order number. Optional: older readings lack it.
    purchaseOrderNumber?: string | null
  }
  lineItems: ExtractedInvoiceLineItem[]
  totals: {
    subtotal: number | null
    vatAmount: number | null
    total: number | null
    // Öresavrundning line on Swedish receipts; negative when rounded down.
    roundingAmount?: number | null
    // BT-113: what the document deducts from the total as settled before
    // this payment (an applied account balance, a credit, a deposit, a gift
    // card), so the amount due is total minus it. Never a card or bank
    // payment of the document itself. Optional: older readings lack it.
    prepaidAmount?: number | null
    // On a document with a row per party (a capital call, a cost split
    // between companies): the sum for all parties. total is then this
    // company's own row, never this figure. Information only: never booked,
    // never matched. Optional: older readings lack it.
    documentTotal?: number | null
  }
  vatBreakdown: VatBreakdownItem[]
  // Amounts visible on non-invoice documents (bankintyg, avtal, contracts)
  // with no invoice-style total. Matching hint only, never booked. Optional:
  // extractions from before the field existed lack it.
  prominentAmounts?: ProminentAmount[]
  // 'prominent' = totals.total was promoted from the document's single
  // prominent amount (promoteSingleProminentAmount), not read off an invoice.
  // Matching treats such a total as fallback-grade; cleared when a user edits
  // totals.total.
  totalSource?: 'prominent' | null
  // Set by the reader (never the model) when the seller it read off an
  // invoice or a credit note is the receiving company itself: the company's
  // own sales invoice, mailed or uploaded to the inbox (crm#1830). The
  // supplier block is emptied and documentKind is 'other' on such a reading,
  // so nothing treats it as a purchase. Read through isOwnIssuedInvoice
  // (lib/documents/inbox-kind.ts), which stops counting it once a person
  // names a seller or types the document.
  sellerIsOwnCompany?: boolean
  // The party the document is addressed to (Kund, Fakturamottagare, Bill to),
  // as read; null or absent when it names none or was read before this.
  buyer?: { name: string | null; orgNumber: string | null; vatNumber: string | null } | null
  // Set by the reader (never the model) when that buyer is provably another
  // company: its organisationsnummer or VAT number is not the receiving
  // company's (markBuyerElsewhere). Read through addressedElsewhere
  // (lib/inkorg/decision.ts), which asks before anything is booked from it.
  buyerIsOtherCompany?: boolean
  // On such a reading: whether it was read as a credit note before it became
  // the company's own (ownSalesReading), which documentKind 'other' no longer
  // says. Read through ownInvoiceIsCredit and ownInvoiceIsSale. Absent on
  // everything else, and on a reading made the company's own before it was
  // written down (then not known either way).
  ownCreditNote?: boolean
  confidence: number
  suggestedTemplateId?: string
  // Set by the caller (not the model) when a long PDF was sliced before
  // extraction: fields were read from `analyzed` of `total` pages (the first
  // pages plus the last, where totals usually sit).
  pages?: { total: number; analyzed: number }
}

export interface ExtractedInvoiceLineItem {
  description: string
  /**
   * What the supplier of an e-invoice wrote about the line beside its name,
   * which is `description`: the phone number a fee is for. For reading only.
   * The words that sort a document or choose an account are read off the name.
   */
  itemDescription?: string | null
  quantity: number
  unitPrice: number | null
  lineTotal: number
  vatRate: number | null
  /** The seller's number for the article (BT-155), or the EAN when the line has only that. Older readings lack it. */
  articleNumber?: string | null
  accountSuggestion: string | null
  suggestedTemplateId?: string
}

export interface VatBreakdownItem {
  rate: number
  base: number
  amount: number
}

/** One amount printed on a non-invoice document, with the document's own label. */
export interface ProminentAmount {
  amount: number
  label: string | null
}

// KPI Report
export interface KPIReport {
  netResult: number                // SEK
  cashPosition: number             // SEK (sum of 19xx account balances)
  outstandingReceivables: number   // SEK
  overdueReceivables: number       // SEK
  outstandingPayables: number      // SEK, open supplier invoices (leverantörsreskontra)
  overduePayables: number          // SEK, the part of outstandingPayables past its due date
  vatLiability: number             // SEK, moms on 26xx not yet moved by a momsredovisning (positive = owe, negative = refund); not ruta 49
  totalRevenue: number             // SEK
  totalExpenses: number            // SEK
  grossMargin: number | null       // percentage, null if no revenue
  expenseRatio: number | null      // percentage, null if no revenue
  avgPaymentDays: number | null    // days, null if fewer than 5 paid invoices
  periodComplete: boolean          // whether selected period is closed/complete
  months: { label: string; income: number; expenses: number; net: number }[]
  period: { start: string; end: string }
  expenseComposition: {
    class4: number
    class5: number
    class6: number
    class7: number
  }
  /** Top expense accounts (BAS classes 4-7) for the period, largest first. */
  topExpenseAccounts: { account_number: string; account_name: string; total: number }[]
  topSuppliers: { supplier_id: string; supplier_name: string; total: number }[]
  /**
   * Foreign-currency supplier invoices excluded from `topSuppliers` because
   * they had neither a SEK total nor an exchange rate. Same contract as
   * `unconverted_fx_count` on the supplier ledger: excluded rows are counted,
   * not silently dropped.
   */
  topSuppliersUnconvertedFxCount: number
}

export interface KPIPreferences {
  visibleKpis: string[]
  kpiOrder: string[]
  accountOverrides: Record<string, string[]>
  /**
   * The month-by-month table (income, expenses, net) under the panes. A
   * boolean rather than a KPI_DEFINITIONS id on purpose: every stored row
   * already carries a complete kpiOrder, which would hide a new id (#2196).
   */
  showMonthlyTable: boolean
}

// ============================================================
// Salary Module Types (Lönehantering)
// ============================================================

export type EmploymentType = 'employee' | 'company_owner' | 'board_member'
export type PersonnelCategory = 'arbetare' | 'tjansteman'
export type SalaryType = 'monthly' | 'hourly'
export type FSkattStatus = 'a_skatt' | 'f_skatt' | 'fa_skatt' | 'not_verified'
export type VacationRule = 'procentregeln' | 'sammaloneregeln' | 'none' | 'semesterersattning'
export type SalaryRunStatus = 'draft' | 'review' | 'approved' | 'paid' | 'booked' | 'corrected'

export type SalaryLineItemType =
  | 'monthly_salary' | 'hourly_salary'
  | 'overtime' | 'overtime_50' | 'overtime_100'
  | 'ob_weekday_evening' | 'ob_weekend' | 'ob_night' | 'ob_holiday'
  | 'bonus' | 'commission'
  | 'gross_deduction_pension' | 'gross_deduction_other'
  | 'benefit_car' | 'benefit_housing' | 'benefit_meals' | 'benefit_wellness' | 'benefit_bike' | 'benefit_other'
  | 'sick_karens' | 'sick_day2_14' | 'sick_day15_plus'
  | 'vab' | 'parental_leave' | 'unpaid_leave' | 'vacation' | 'semesterersattning'
  | 'traktamente_taxfree' | 'traktamente_taxable'
  | 'mileage_taxfree' | 'mileage_taxable'
  | 'expense_reimbursement'
  | 'net_deduction_advance' | 'net_deduction_union' | 'net_deduction_benefit_payment'
  | 'net_deduction_other'
  | 'oresavrundning'
  | 'correction' | 'other'
  /** A row of words only, no money (lib/salary/text-rows.ts). */
  | 'text'

export type ShiftPremiumItemType =
  | 'overtime_50' | 'overtime_100'
  | 'ob_weekday_evening' | 'ob_weekend' | 'ob_night' | 'ob_holiday'

/**
 * How a premium hour is priced (migration 20261027213119):
 *   percent_of_hourly  premium_percent of the hourly wage (hourly_divisor,
 *                      when set, derives a monthly-paid employee's timlön
 *                      as full-time månadslön / hourly_divisor);
 *   monthly_divisor    månadslön / monthly_divisor, monthly-paid only;
 *   sek_per_hour       fixed kronor per hour.
 */
export type ShiftPremiumAmountForm = 'percent_of_hourly' | 'monthly_divisor' | 'sek_per_hour'

export interface ShiftPremiumRule {
  id: string
  company_id: string
  name: string
  applies_to_all_employees: boolean
  applies_to_employee_ids: string[]
  /** ISO weekday array: 1 = Monday … 7 = Sunday. */
  day_of_week: number[]
  /** 'HH:MM' or 'HH:MM:SS' (PostgreSQL TIME). */
  start_time: string
  /** 'HH:MM' or 'HH:MM:SS'. End values <= start mean the window wraps midnight. */
  end_time: string
  amount_form: ShiftPremiumAmountForm
  /** percent_of_hourly only (else null). */
  premium_percent: number | null
  /** monthly_divisor only (else null). */
  monthly_divisor: number | null
  /** sek_per_hour only (else null). */
  sek_per_hour: number | null
  /** percent_of_hourly only, optional. */
  hourly_divisor: number | null
  /** First date (inclusive). Null only on rules from before validity existed. */
  valid_from: string | null
  /** Last date (inclusive). Null = open-ended. */
  valid_to: string | null
  item_type: ShiftPremiumItemType
  priority: number
  is_active: boolean
  created_at: string
  updated_at: string
  created_by: string | null
}

export interface Employee {
  id: string
  company_id: string
  user_id: string
  first_name: string
  last_name: string
  personnummer: string
  personnummer_last4: string
  /** Anställningsnummer: the key another system (a time system, a payroll
   * app, a PAXml anstid) names the employee by; unique per company whatever
   * its case (migration 20261211100000). Null when none is set. */
  employee_number?: string | null
  /**
   * Where the employee works, for the arbetsgivardeklaration (fält 245, 246
   * and 060; lib/salary/agi/workplace.ts, migration 20261211104417): the one
   * tjänsteställe's street and ort together, or workplace_several; neither is
   * not answered. Absent before the migration.
   */
  workplace_street?: string | null
  workplace_city?: string | null
  workplace_several?: boolean
  arbetsstallenummer?: number | null
  /**
   * Regionalt stöd: works at a fast driftställe in a stödområde
   * (lib/salary/regional-support.ts, migration 20261213114634). Counts only
   * while company_settings.salary_regional_support is on. Absent before the
   * migration.
   */
  regional_support?: boolean
  /**
   * FoU-avdrag: works with research or development, so every salary run asks
   * whether the month gives the avdrag (lib/salary/rd-month.ts, migration
   * 20261223150507). Absent before the migration.
   */
  rd_deduction?: boolean
  /**
   * Idrottsersättning from an ideell förening: no skatteavdrag and no
   * arbetsgivaravgifter (lib/salary/sports-compensation.ts, migration
   * 20261220180537). Absent before the migration.
   */
  sports_compensation?: boolean
  /**
   * An A1 certificate from another country, first and last day, both or
   * neither: no arbetsgivaravgifter on pay for days it covers
   * (lib/salary/foreign-social-insurance.ts, migration 20261229034000).
   * Absent before the migration.
   */
  foreign_social_insurance_from?: string | null
  foreign_social_insurance_to?: string | null
  employment_type: EmploymentType
  // Which BAS wage series the employee books on (employment_type 'employee'
  // only): arbetare 70xx, tjänstemän 72xx. lib/salary/account-mapping.ts.
  personnel_category: PersonnelCategory
  employment_start: string
  employment_end: string | null
  employment_degree: number
  salary_type: SalaryType
  monthly_salary: number | null
  hourly_rate: number | null
  tax_table_number: number | null
  tax_column: number
  tax_municipality: string | null
  jamkning_percentage: number | null
  jamkning_valid_from: string | null
  jamkning_valid_to: string | null
  /** Förhöjt skatteavdrag (SFL 11 kap. 22 §), whole kronor per run. Exclusive with extra_tax_percentage. */
  extra_tax_amount: number | null
  /** Förhöjt skatteavdrag as a requested total percentage of taxable income. Exclusive with extra_tax_amount. */
  extra_tax_percentage: number | null
  is_sidoinkomst: boolean
  f_skatt_status: FSkattStatus
  f_skatt_verified_at: string | null
  clearing_number: string | null
  bank_account_number: string | null
  vacation_rule: VacationRule
  vacation_days_per_year: number
  vacation_days_saved: number
  semestertillagg_rate: number
  /** Kollektivavtal semesterlön rate (0.135 = 13.5 %); null = statutory. */
  vacation_pay_rate: number | null
  // Arbetsschema-lite: weekly schedule driving the hourly/daily divisors
  // (173/21 at the defaults). employment_degree keeps prorating base salary;
  // these ONLY drive divisors.
  hours_per_week: number
  workdays_per_week: number
  email: string | null
  phone: string | null
  address_line1: string | null
  postal_code: string | null
  city: string | null
  /** Fora uppmärkning (FOK code, e.g. FOK306834); null = not reported to Fora. */
  fora_fok_id: string | null
  /** The date fora_fok_id applies from; set together with it. */
  fora_fok_start_date: string | null
  specification_number: number | null
  vaxa_stod_eligible: boolean
  vaxa_stod_start: string | null
  vaxa_stod_end: string | null
  // Dimensions PR8: bag ({sie_dim_no: code}) applied to this employee's P&L
  // cost lines when a salary run is booked. jsonb DEFAULT '{}'. Optional in
  // TS for pre-migration fixtures.
  default_dimensions?: Record<string, string>
  is_active: boolean
  created_at: string
  updated_at: string
}

/**
 * An employee as returned by the read surfaces (`/api/salary/employees`,
 * `/api/salary/employees/{id}`, `/api/salary/runs/{id}`,
 * `/api/salary/runs/{id}/employees/{employeeId}`) and by the v1 REST write
 * responses.
 *
 * `personnummer` is deliberately ABSENT: the column holds AES-256-GCM
 * ciphertext, and the display form is carried under the separate, read-only
 * `personnummer_masked` key. Returning the mask under the writable key name
 * would let a client that reads an object and writes it back post the mask
 * into the encrypt path, so the two names never collide by construction.
 */
export type EmployeeMasked = Omit<Employee, 'personnummer'> & {
  personnummer_masked: string
}

export interface SalaryRun {
  id: string
  company_id: string
  user_id: string
  period_year: number
  period_month: number
  payment_date: string
  // Avvikelseperiod snapshotted at creation; null on both = the pay month.
  deviation_period_start: string | null
  deviation_period_end: string | null
  status: SalaryRunStatus
  voucher_series: string
  total_gross: number
  total_tax: number
  total_net: number
  total_avgifter: number
  total_vacation_accrual: number
  total_employer_cost: number
  salary_entry_id: string | null
  avgifter_entry_id: string | null
  vacation_entry_id: string | null
  agi_generated_at: string | null
  agi_submitted_at: string | null
  payment_file_format: 'bg_lb' | 'pain001' | null
  payment_file_generated_at: string | null
  /** Version of the run's pain.001 (its MsgId and EndToEndIds), raised only by a confirmed new version. */
  payment_file_version?: number
  calculation_params: Record<string, unknown> | null
  approved_by: string | null
  approved_at: string | null
  paid_at: string | null
  booked_at: string | null
  booked_by: string | null
  notes: string | null
  is_correction: boolean
  corrects_run_id: string | null
  /** The run's number in its period: 1 for the ordinary run, 2 and up for an extra run (migration 20261128090000). */
  run_number?: number
  /** The payslip lines come finished from another system (migration 20261210220000, lib/salary/external-pay-lines.ts). */
  external_pay_lines?: boolean
  // Payslip sections the employee copy was issued with (migration
  // 20260930200000). All null until the payslips first go to employees;
  // written once (lib/salary/payslips/section-snapshot).
  payslip_sections_issued_at: string | null
  payslip_show_employer_cost: boolean | null
  payslip_show_breakdown: boolean | null
  created_at: string
  updated_at: string
  // Relations
  employees?: SalaryRunEmployee[]
}

export interface SalaryRunEmployee {
  id: string
  salary_run_id: string
  employee_id: string
  company_id: string
  employment_degree: number
  monthly_salary: number
  salary_type: string
  hours_worked: number | null
  gross_salary: number
  gross_deductions: number
  benefit_values: number
  taxable_income: number
  tax_withheld: number
  /** The part of tax_withheld that is the employee's requested förhöjt skatteavdrag (0 when none). */
  extra_tax_withheld: number
  tax_withheld_override: number | null
  net_deductions: number
  net_salary: number
  avgifter_rate: number
  avgifter_amount: number
  avgifter_amount_override: number | null
  avgifter_basis: number
  avgifter_category: string | null
  avgifter_basis_override: number | null
  override_reason: string | null
  vacation_accrual: number
  vacation_accrual_avgifter: number
  tax_table_number: number | null
  tax_column: number | null
  tax_table_year: number | null
  sick_days: number
  vab_days: number
  parental_days: number
  /** Days off on the payslip's vacation lines, as entered. */
  vacation_days_taken: number
  /** Paid semesterdagar each of those days off used: 1.25 at four days a
   *  week (vacation-net-days.ts). null on rows calculated before 2026-10-12
   *  reads as 1. */
  vacation_paid_days_per_day_off: number | null
  calculation_breakdown: Record<string, unknown> | null
  /** The hourly rate and employment degree the calculation of an ordinary run
   *  priced this payslip on; a correction copies them and prices from them
   *  (line-item-roles.ts pricedRateAndDegree). NULL degree: none saved. */
  priced_hourly_rate?: number | null
  priced_employment_degree?: number | null
  /** The employer's FoU-avdrag answer for the payout month, with who gave it
   *  and when (lib/salary/rd-month.ts). Null: not answered, no avdrag. */
  rd_month?: 'hours_met' | 'four_months_before' | 'not_met' | null
  /** The month the answer is about, YYYY-MM: read both through rdMonthAnswer (rd-month-answers.ts). */
  rd_month_period?: string | null
  rd_month_set_by?: string | null
  rd_month_set_at?: string | null
  ytd_gross: number
  ytd_tax: number
  /** null = unknown: the cutover opening balance had no historical net
   *  (migration 20260919130000); the payslip prints "Underlag saknas". */
  ytd_net: number | null
  created_at: string
  updated_at: string
  // Relations
  employee?: Employee
  line_items?: SalaryLineItem[]
}

export interface SalaryLineItem {
  id: string
  salary_run_employee_id: string
  company_id: string
  item_type: SalaryLineItemType
  description: string
  quantity: number | null
  unit_price: number | null
  amount: number
  is_taxable: boolean
  is_avgift_basis: boolean
  is_vacation_basis: boolean
  is_gross_deduction: boolean
  is_net_deduction: boolean
  account_number: string | null
  sort_order: number
  /** The registered utlägg an expense_reimbursement line repays (#2331). */
  source_expense_claim_id?: string | null
  /** The körjournal trips a mileage line pays (claimed and freed with the line). */
  source_mileage_trip_ids?: string[] | null
  /** Engångsskatt percentage (migration 20260919120200); null = taxed by the monthly table. */
  one_off_tax_percent?: number | null
  /** Engine provenance (migration 20260919120000): 'vacation_compensation' on the
   *  semesterersättning row run-calculation derives, 'vacation_pay' on the
   *  vacation rows it derives (migration 20261023142500): the days from the
   *  payroll calendar and the pay for vacation days; null on manual rows. */
  calculation_source?: 'vacation_compensation' | 'vacation_pay' | null
  /** Which vacation pool a vacation line draws from (migration 20260919130100);
   *  null = paid. Only on item_type 'vacation'. */
  vacation_category?: 'paid' | 'extra_paid' | 'saved' | 'unpaid' | 'advance' | null
  /** Origin year (YYYY) of the sparade dagar a 'saved' line consumes; null = oldest first. */
  vacation_saved_year?: string | null
  /** The benefit a net_deduction_benefit_payment row pays for (employee_benefits
   *  benefit_type, migration 20261028030447); null = the payslip's only benefit type. */
  benefit_type?: 'bike' | 'car' | 'meals' | 'housing' | 'wellness' | 'other' | null
  /** A manual semesterersättning row paying semesterlön for rörliga lönedelar
   *  with the salary under a central kollektivavtal (migration 20261125180000,
   *  lib/salary/variable-vacation-pay.ts); absent before the migration. */
  settles_variable_vacation_pay?: boolean
  /** The company pay type the line was made from (migration 20261210222100,
   *  lib/salary/pay-types.ts); null or absent on a line made from a type alone. */
  pay_type_id?: string | null
  created_at: string
  updated_at: string
}

/**
 * A company pay type (löneartsregister, migration 20261210222100): a code and
 * a name over one payslip line type, with an optional account and default
 * price. Tax, avgifter, AGI field and vacation basis follow item_type.
 */
export interface SalaryPayType {
  id: string
  company_id: string
  code: string
  name: string
  item_type: SalaryLineItemType
  account_number: string | null
  default_unit_price: number | null
  is_active: boolean
  /** Employees may report quantities of it through their own login (lib/salary/pay-input-reports.ts). */
  employee_reportable: boolean
  created_at: string
  updated_at: string
}

/**
 * A `pending_operations` row a chat conversation staged and nobody has answered
 * yet, as returned by GET /api/agent/conversations/[id] and by the /chat/[id]
 * server page.
 *
 * Approval cards ride on streamed events that are never persisted, so this is
 * what lets a resumed thread show its still-open proposal instead of silently
 * dropping it. `operation_type` is the bare action name as stored
 * ('categorize_transaction'), not the prefixed MCP tool name.
 */
export interface StoredStagedOperation {
  id: string
  /** The proposal's number (PendingOperation.operation_number); absent before the column exists. */
  operation_number?: number | null
  operation_type: string
  title?: string | null
  /** The title's message (PendingOperation.title_i18n): the card says it in the viewer's language. */
  title_i18n?: unknown
  risk_level?: string | null
  preview_data?: unknown
  params?: Record<string, unknown> | null
}

// ============================================================
// Körjournal (mileage trips)
// ============================================================

export type MileageVehicleType = 'own_car' | 'company_car_fossil' | 'company_car_electric'

export type MileageTripStatus = 'draft' | 'booked'

/** A `mileage_trips` row: one business trip in the körjournal. */
export interface MileageTrip {
  id: string
  company_id: string
  user_id: string
  employee_id: string | null
  trip_date: string
  vehicle_type: MileageVehicleType
  vehicle_registration: string | null
  odometer_start: number | null
  odometer_end: number | null
  distance_km: number
  from_location: string
  to_location: string
  purpose: string
  visited: string | null
  is_round_trip: boolean
  status: MileageTripStatus
  journal_entry_id: string | null
  salary_run_id: string | null
  notes: string | null
  created_via: 'manual' | 'mcp' | 'import'
  created_at: string
  updated_at: string
}

export interface CreateMileageTripInput {
  trip_date: string
  vehicle_type?: MileageVehicleType
  vehicle_registration?: string | null
  odometer_start?: number | null
  odometer_end?: number | null
  distance_km: number
  from_location: string
  to_location: string
  purpose: string
  visited?: string | null
  is_round_trip?: boolean
  employee_id?: string | null
  notes?: string | null
  created_via?: 'manual' | 'mcp' | 'import'
}

/** Per-vehicle-type aggregation of draft trips for a period. */
export interface MileagePeriodSummary {
  vehicle_type: MileageVehicleType
  trip_count: number
  total_km: number
  total_mil: number
  rate_per_mil: number
  amount: number
}
