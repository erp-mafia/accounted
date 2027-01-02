/**
 * Shared test helpers: mock factories and fixture builders
 */
import { vi } from 'vitest'
import type {
  Transaction,
  FiscalPeriod,
  JournalEntry,
  JournalEntryLine,
  DocumentAttachment,
  Invoice,
  Customer,
  Supplier,
  SupplierInvoice,
  CompanySettings,
  InvoiceInboxItem,
  CategorizationTemplate,
} from '@/types'
import type { SIEVoucher, SIETransactionLine } from '@/lib/import/types'
import type { Extension, ExtensionContext } from '@/lib/extensions/types'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

// ============================================================
// Chainable Supabase mock
// ============================================================

/**
 * listFactors() for a user without a verified factor: the shared mocks'
 * default, since requireAuth consults it for every AAL1 session.
 */
export const NO_VERIFIED_FACTORS = {
  data: { all: [], totp: [], phone: [], webauthn: [] },
  error: null,
}

/**
 * Creates a deeply chainable mock that mirrors the Supabase client API.
 *
 * Usage:
 *   const { supabase, mockResult } = createMockSupabase()
 *   mockResult({ data: [...], error: null })
 *   const { data } = await supabase.from('table').select('*').eq('id', '1').single()
 */
export function createMockSupabase() {
  // The value that terminal calls (.single(), .maybeSingle(), or the chain itself) resolve to
  let pendingResult: { data: unknown; error: unknown; count?: number | null } = {
    data: null,
    error: null,
  }

  const mockResult = (result: {
    data?: unknown
    error?: unknown
    count?: number | null
  }) => {
    pendingResult = {
      data: result.data ?? null,
      error: result.error ?? null,
      count: result.count ?? null,
    }
  }

  // Build a proxy that returns itself for any chained method call,
  // and resolves to pendingResult when awaited.
  const buildChain = (): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          // Make the chain thenable: resolves to pendingResult
          return (resolve: (v: unknown) => void) => resolve(pendingResult)
        }
        // Return a function that returns a new chain
        return (..._args: unknown[]) => buildChain()
      },
    }
    return new Proxy({}, handler)
  }

  // Storage mock
  const storageMock = {
    from: vi.fn().mockReturnValue({
      upload: vi.fn().mockResolvedValue({ data: {}, error: null }),
      download: vi.fn().mockResolvedValue({
        data: new Blob(['test']),
        error: null,
      }),
      remove: vi.fn().mockResolvedValue({ data: [], error: null }),
      createSignedUrl: vi.fn().mockResolvedValue({
        data: { signedUrl: 'https://example.com/signed' },
        error: null,
      }),
      getPublicUrl: vi.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      }),
    }),
  }

  const supabase = {
    from: vi.fn().mockImplementation(() => buildChain()),
    rpc: vi.fn().mockImplementation(() => buildChain()),
    storage: storageMock,
  }

  return { supabase, mockResult }
}

// ============================================================
// Fixture factories
// ============================================================

let _counter = 0
const nextId = () => `test-${++_counter}`

export function makeTransaction(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    bank_connection_id: null,
    cash_account_id: null,
    external_id: null,
    date: '2024-06-15',
    description: 'ICA MAXI STOCKHOLM',
    original_description: 'ICA MAXI STOCKHOLM',
    title_edited_at: null,
    amount: -299.0,
    currency: 'SEK',
    amount_sek: null,
    exchange_rate: null,
    exchange_rate_date: null,
    category: 'uncategorized',
    is_business: null,
    invoice_id: null,
    supplier_invoice_id: null,
    potential_invoice_id: null,
    potential_supplier_invoice_id: null,
    journal_entry_id: null,
    mcc_code: null,
    merchant_name: 'ICA Maxi',
    transaction_method: null,
    bank_transaction_code: null,
    proprietary_bank_transaction_code: null,
    reconciliation_method: null,
    is_ignored: false,
    receipt_id: null,
    document_id: null,
    import_source: null,
    reference: null,
    counterparty_iban: null,
    counterparty_account: null,
    notes: null,
    created_at: '2024-06-15T14:30:00Z',
    updated_at: '2024-06-15T14:30:00Z',
    ...overrides,
  }
}

export function makeFiscalPeriod(overrides: Partial<FiscalPeriod> = {}): FiscalPeriod {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    name: 'FY 2024',
    period_start: '2024-01-01',
    period_end: '2024-12-31',
    is_closed: false,
    closed_at: null,
    locked_at: null,
    retention_expires_at: null,
    opening_balances_set: false,
    closing_entry_id: null,
    opening_balance_entry_id: null,
    previous_period_id: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    ...overrides,
  }
}

export function makeJournalEntry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    fiscal_period_id: 'period-1',
    voucher_number: 1,
    voucher_series: 'A',
    entry_date: '2024-06-15',
    description: 'Test entry',
    source_type: 'manual',
    source_id: null,
    source_voucher_series: null,
    source_voucher_number: null,
    status: 'posted',
    committed_at: '2024-06-15T14:30:00Z',
    reversed_by_id: null,
    reverses_id: null,
    correction_of_id: null,
    attachment_urls: null,
    notes: null,
    commit_method: null,
    committed_actor_type: null,
    committed_actor_label: null,
    rubric_version: null,
    created_at: '2024-06-15T14:30:00Z',
    updated_at: '2024-06-15T14:30:00Z',
    ...overrides,
  }
}

export function makeJournalEntryLine(
  overrides: Partial<JournalEntryLine> = {}
): JournalEntryLine {
  return {
    id: nextId(),
    journal_entry_id: 'entry-1',
    account_number: '1930',
    account_id: null,
    debit_amount: 0,
    credit_amount: 0,
    currency: 'SEK',
    amount_in_currency: null,
    exchange_rate: null,
    line_description: null,
    tax_code: null,
    cost_center: null,
    project: null,
    sort_order: 0,
    created_at: '2024-06-15T14:30:00Z',
    ...overrides,
  }
}

export function makeDocumentAttachment(
  overrides: Partial<DocumentAttachment> = {}
): DocumentAttachment {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    storage_path: 'documents/user-1/file.pdf',
    file_name: 'file.pdf',
    file_size_bytes: 1024,
    mime_type: 'application/pdf',
    sha256_hash: 'abc123',
    version: 1,
    original_id: null,
    superseded_by_id: null,
    is_current_version: true,
    uploaded_by: 'user-1',
    upload_source: 'file_upload',
    digitization_date: '2024-06-15T14:30:00Z',
    journal_entry_id: null,
    journal_entry_line_id: null,
    prev_version_hash: null,
    last_integrity_check_at: null,
    created_at: '2024-06-15T14:30:00Z',
    updated_at: '2024-06-15T14:30:00Z',
    ...overrides,
  }
}

export function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    customer_id: 'customer-1',
    invoice_number: 'F-2024001',
    invoice_date: '2024-06-15',
    due_date: '2024-07-15',
    delivery_date: null,
    status: 'draft',
    currency: 'SEK',
    exchange_rate: null,
    exchange_rate_date: null,
    subtotal: 10000,
    subtotal_sek: null,
    vat_amount: 2500,
    vat_amount_sek: null,
    total: 12500,
    total_sek: null,
    ore_rounding: null,
    vat_treatment: 'standard_25',
    vat_rate: 25,
    moms_ruta: '10',
    your_reference: null,
    our_reference: null,
    notes: null,
    reverse_charge_text: null,
    credited_invoice_id: null,
    document_type: 'invoice',
    converted_from_id: null,
    paid_at: null,
    paid_amount: null,
    remaining_amount: 12500,
    created_at: '2024-06-15T14:30:00Z',
    updated_at: '2024-06-15T14:30:00Z',
    ...overrides,
  }
}

export function makeCustomer(overrides: Partial<Customer> = {}): Customer {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    name: 'Test AB',
    customer_type: 'swedish_business',
    customer_number: null,
    email: 'kontakt@test.se',
    phone: null,
    address_line1: 'Storgatan 1',
    address_line2: null,
    postal_code: '111 22',
    city: 'Stockholm',
    country: 'SE',
    org_number: '5566778899',
    vat_number: 'SE556677889901',
    vat_number_validated: true,
    vat_number_validated_at: '2024-01-01T00:00:00Z',
    personal_number: null,
    contact_person: null,
    invoice_email_cc_addresses: null,
    invoice_email_bcc_addresses: null,
    language: 'sv',
    default_payment_terms: 30,
    invoice_reference: null,
    invoice_marking: null,
    services_supplied_abroad: false,
    notes: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    ...overrides,
  }
}

/**
 * A VAT registration in the Netherlands with every account a sale needs, as
 * the app names them when it is added.
 */
export function makeVatRegistration(overrides: Partial<VatRegistrationDto> = {}): VatRegistrationDto {
  const account = (account_number: string, purpose: VatRegistrationDto['accounts'][number]['purpose'], rate: number | null = null) => ({
    account_number,
    account_name: `Konto ${account_number}`,
    purpose,
    rate,
    is_default: true,
  })
  return {
    vat_registration_id: '6f1d0000-0000-4000-8000-000000000001',
    country: 'NL',
    vat_number: 'NL123456789B13',
    currency: 'EUR',
    rates: [21, 9],
    valid_from: null,
    valid_to: null,
    archived: false,
    accounts: [
      account('3110', 'sales_local', 21),
      account('3111', 'sales_local', 9),
      account('3112', 'sales_reverse_charge'),
      account('3113', 'sales_eu'),
      account('3114', 'sales_export'),
      account('2680', 'output_vat'),
      account('2681', 'output_vat_self'),
      account('2682', 'input_vat'),
      account('2683', 'settlement'),
    ],
    missing_accounts: [],
    ...overrides,
  }
}

/** The registration as the database has it, with its accounts, for a test that lets the app read it. */
export function vatRegistrationRow(registration: VatRegistrationDto = makeVatRegistration(), companyId = 'company-1') {
  return {
    id: registration.vat_registration_id,
    company_id: companyId,
    country: registration.country,
    vat_number: registration.vat_number,
    currency: registration.currency,
    rates: registration.rates.map(String),
    valid_from: registration.valid_from,
    valid_to: registration.valid_to,
    archived_at: registration.archived ? '2026-12-01T00:00:00Z' : null,
    created_at: '2026-11-01T00:00:00Z',
    accounts: registration.accounts.map(({ account_name, ...account }) => ({ ...account, account: { account_name } })),
  }
}

/** The kontoplan rows of a registration's accounts: the sales accounts are kept out of the Swedish declaration. */
export function vatRegistrationChart(registration: VatRegistrationDto = makeVatRegistration(), companyId = 'company-1') {
  return registration.accounts.map(({ account_number, account_name, purpose }) => ({
    account_number,
    account_name,
    company_id: companyId,
    is_active: true,
    default_vat_treatment: purpose.startsWith('sales_') ? 'foreign_registration' : null,
  }))
}

export function makeSupplier(overrides: Partial<Supplier> = {}): Supplier {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    name: 'Leverantör AB',
    supplier_type: 'swedish_business',
    email: 'info@leverantor.se',
    phone: null,
    address_line1: 'Industrivägen 5',
    address_line2: null,
    postal_code: '123 45',
    city: 'Göteborg',
    country: 'SE',
    org_number: '5599887766',
    vat_number: null,
    bankgiro: '123-4567',
    plusgiro: null,
    bank_account: null,
    iban: null,
    bic: null,
    bank_name: null,
    clearing_number: null,
    account_number: null,
    default_expense_account: '6200',
    default_payment_terms: 30,
    default_currency: 'SEK',
    notes: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    ...overrides,
  }
}

export function makeSupplierInvoice(
  overrides: Partial<SupplierInvoice> = {}
): SupplierInvoice {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    supplier_id: 'supplier-1',
    arrival_number: 1,
    supplier_invoice_number: 'LF-001',
    invoice_date: '2024-06-01',
    due_date: '2024-07-01',
    received_date: '2024-06-02',
    delivery_date: null,
    status: 'registered',
    approved_at: null,
    currency: 'SEK',
    exchange_rate: null,
    exchange_rate_date: null,
    subtotal: 8000,
    subtotal_sek: null,
    vat_amount: 2000,
    vat_amount_sek: null,
    total: 10000,
    total_sek: null,
    ore_rounding: null,
    vat_treatment: 'standard_25',
    reverse_charge: false,
    payment_reference: null,
    paid_at: null,
    paid_amount: 0,
    remaining_amount: 10000,
    is_credit_note: false,
    credited_invoice_id: null,
    registration_journal_entry_id: null,
    payment_journal_entry_id: null,
    transaction_id: null,
    document_id: null,
    paid_with_private_funds: false,
    bank_entered_at: null,
    notes: null,
    created_at: '2024-06-02T00:00:00Z',
    updated_at: '2024-06-02T00:00:00Z',
    ...overrides,
  }
}

export function makeCompanySettings(
  overrides: Partial<CompanySettings> = {}
): CompanySettings {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    entity_type: 'enskild_firma',
    company_name: 'Test Firma',
    default_our_reference: null,
    org_number: '199001011234',
    address_line1: 'Testgatan 1',
    address_line2: null,
    postal_code: '111 22',
    city: 'Stockholm',
    country: 'SE',
    phone: null,
    email: null,
    website: null,
    pays_salaries: false,
    f_skatt: true,
    // A coherent momsregistrerad company: registered implies a number on file
    // (ML 17 kap. 24 §). Tests exercising the missing-number state override
    // vat_number to null explicitly.
    vat_registered: true,
    vat_small_business_exemption: false,
    vat_number: 'SE556012579001',
    moms_period: 'quarterly',
    periodisk_sammanstallning_period: 'quarterly',
    vat_taxable_base_over_40m: false,
    vat_has_eu_trade: false,
    vat_filing_method: 'electronic',
    periodisk_sammanstallning_enabled: false,
    periodisk_sammanstallning_filing_method: 'electronic',
    kontrolluppgifter_enabled: false,
    rot_rut_enabled: false,
    oss_enabled: false,
    ioss_enabled: false,
    intrastat_enabled: false,
    punktskatt_enabled: false,
    fyllnadsinbetalning_enabled: false,
    tax_contact_name: null,
    tax_contact_phone: null,
    tax_contact_email: null,
    fiscal_year_start_month: 1,
    preliminary_tax_monthly: null,
    bank_name: null,
    clearing_number: null,
    account_number: null,
    bankgiro: null,
    plusgiro: null,
    swish: null,
    iban: null,
    bic: null,
    accounting_method: 'accrual',
    invoice_prefix: 'F',
    next_invoice_number: 1,
    next_arrival_number: 1,
    next_delivery_note_number: 1,
    next_quote_number: 1,
    invoice_default_days: 30,
    invoice_default_notes: null,
    bookkeeping_locked_through: null,
    auto_lock_period_days: null,
    default_voucher_series: 'A',
    default_voucher_series_per_source_type: {
      manual: 'A',
      invoice_created: 'A',
      invoice_paid: 'A',
      invoice_cash_payment: 'A',
      credit_note: 'A',
      supplier_invoice_registered: 'A',
      supplier_invoice_paid: 'A',
      supplier_invoice_cash_payment: 'A',
      supplier_invoice_privately_paid: 'A',
      supplier_credit_note: 'A',
      salary_payment: 'A',
      bank_transaction: 'A',
      reminder_fee: 'A',
      opening_balance: 'A',
      year_end: 'A',
      currency_revaluation: 'A',
      inbox_item: 'A',
      import: 'A',
      system: 'A',
      storno: 'A',
      correction: 'A',
    },
    voucher_series_labels: {},
    last_supplier_payment_account: null,
    ore_rounding: true,
    invoice_show_ocr: true,
    invoice_ocr_length_digit: false,
    invoice_show_bankgiro: true,
    invoice_show_plusgiro: true,
    invoice_show_swish: true,
    invoice_show_payment_qr: false,
    invoice_qr_mode: 'auto',
    invoice_show_logo: true,
    invoice_show_company_name: true,
    invoice_company_name_position: 'header',
    invoice_late_fee_text: null,
    invoice_credit_terms_text: null,
    invoice_primary_color: '#1a1a1a',
    invoice_accent_color: '#666666',
    invoice_font_family: 'Helvetica',
    invoice_custom_font_path: null,
    invoice_custom_font_name: null,
    invoice_header_text: null,
    invoice_footer_text: null,
    invoice_email_texts: null,
    invoice_payment_links_enabled: false,
    invoice_send_order: null,
    send_invoice_reminders: true,
    reminder_text_overrides: null,
    reminder_days_level_1: 15,
    reminder_days_level_2: 30,
    reminder_days_level_3: 45,
    reminder_fee_enabled: true,
    reminder_fee_amount: 60,
    reminder_interest_rate_override: null,
    dimensions_enabled: false,
    mileage_enabled: false,
    sales_orders_enabled: false,
    quotes_enabled: true,
    proforma_enabled: true,
    recurring_invoices_enabled: true,
    self_billing_enabled: true,
    preferred_payment_format: 'pain001',
    salary_pay_day: 25,
    salary_default_bank: null,
    salary_net_rounding: false,
    salary_payslip_show_employer_cost: true,
    salary_payslip_show_breakdown: true,
    salary_regional_support: false,
    salary_deviation_period: 'same_month',
    salary_vacation_year_basis: 'calendar',
    logo_url: null,
    onboarding_step: 6,
    onboarding_complete: true,
    sector_slug: null,
    is_sandbox: false,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    ...overrides,
  }
}

export function makeInvoiceInboxItem(
  overrides: Partial<InvoiceInboxItem> = {}
): InvoiceInboxItem {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    status: 'received',
    source: 'upload',
    email_from: null,
    email_subject: null,
    email_received_at: null,
    email_body_text: null,
    resend_email_id: null,
    resend_attachment_id: null,
    document_id: null,
    extracted_data: null,
    matched_supplier_id: null,
    created_supplier_invoice_id: null,
    matched_transaction_id: null,
    created_journal_entry_id: null,
    error_message: null,
    raw_email_payload: null,
    correlation_id: null,
    created_at: '2024-06-15T14:30:00Z',
    updated_at: '2024-06-15T14:30:00Z',
    ...overrides,
  }
}

// ============================================================
// API Route Test Helpers
// ============================================================

/**
 * Build a Request object for testing Next.js API route handlers.
 */
export function createMockRequest(
  url: string,
  options?: {
    method?: string
    body?: unknown
    searchParams?: Record<string, string>
    /** Extra request headers, e.g. `cookie` for routes that read one. */
    headers?: Record<string, string>
  }
): Request {
  const fullUrl = new URL(url, 'http://localhost:3000')
  if (options?.searchParams) {
    for (const [key, value] of Object.entries(options.searchParams)) {
      fullUrl.searchParams.set(key, value)
    }
  }
  return new Request(fullUrl.toString(), {
    method: options?.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...options?.headers },
    ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
  })
}

/**
 * Build the Request a cron route receives. verifyCronSecret reads only the
 * authorization header (and the path, to name the job in failure reports);
 * pass `authorization` when a test exercises the secret check itself.
 */
export function createCronRequest(path: string, authorization?: string): Request {
  return new Request(
    new URL(path, 'http://localhost:3000').toString(),
    authorization ? { headers: { authorization } } : undefined,
  )
}

/**
 * Parse NextResponse to {status, body}.
 */
export async function parseJsonResponse<T = unknown>(
  response: Response
): Promise<{ status: number; body: T }> {
  const body = (await response.json()) as T
  return { status: response.status, body }
}

/**
 * Build Promise-based params for Next.js 16 dynamic routes.
 */
export function createMockRouteParams<T extends Record<string, string>>(
  params: T
): { params: Promise<T> } {
  return { params: Promise.resolve(params) }
}

/**
 * The bank link core's reads after the verifikat (lib/transactions/bank-link.ts),
 * for a queued-mock test of a link that goes on: the settlement account of a
 * row without a cash account (no enabled account in its currency answers
 * 1930), the voucher's line on 1930, then who else holds that bank leg
 * (lib/transactions/voucher-bank-leg.ts: bank_line slices, pointers): nobody.
 */
export function enqueueBankLinkLeg(
  enqueue: (result: { data?: unknown; error?: unknown }) => void,
  /** The voucher's bank line, signed like the row (+ debit, - credit): the row's own amount for a link that fits. */
  bankLine = 1000,
): void {
  enqueue({ data: [], error: null }) // cash_accounts in the row's currency
  enqueue({
    data: [{ account_number: '1930', debit_amount: Math.max(bankLine, 0), credit_amount: Math.max(-bankLine, 0) }],
    error: null,
  }) // the voucher's bank line
  enqueue({ data: [], error: null }) // bank_line slices other rows hold on the verifikat
  enqueue({ data: [], error: null }) // other rows whose pointer names the verifikat
}

/**
 * Queue-based Supabase mock for routes with multiple sequential DB calls.
 *
 * Each call to `.from()` or `.rpc()` consumes the next result in the queue.
 */
export function createQueuedMockSupabase() {
  const queue: { data: unknown; error: unknown; count?: number | null }[] = []

  const enqueue = (result: {
    data?: unknown
    error?: unknown
    count?: number | null
  }) => {
    queue.push({
      data: result.data ?? null,
      error: result.error ?? null,
      count: result.count ?? null,
    })
  }

  const enqueueMany = (
    results: { data?: unknown; error?: unknown; count?: number | null }[]
  ) => {
    for (const r of results) {
      enqueue(r)
    }
  }

  /**
   * Every chained builder call, in order: { table, method, args }. The proxy
   * otherwise swallows its arguments, so filters and update payloads were
   * invisible to assertions. Recording is passive: it changes nothing about
   * what a chain resolves to.
   */
  const calls: { table: string; method: string; args: unknown[] }[] = []

  /** Args of the first `method` call made against `table`, or undefined. */
  const findCall = (table: string, method: string): unknown[] | undefined =>
    calls.find((c) => c.table === table && c.method === method)?.args

  /** Args of every `method` call made against `table`. */
  const findCalls = (table: string, method: string): unknown[][] =>
    calls.filter((c) => c.table === table && c.method === method).map((c) => c.args)

  const reset = () => {
    queue.length = 0
    calls.length = 0
  }

  const buildChain = (table: string): unknown => {
    // Capture the result at chain creation (when from/rpc is called)
    const result = queue.shift() || { data: null, error: null, count: null }

    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => resolve(result)
        }
        return (...args: unknown[]) => {
          calls.push({ table, method: String(prop), args })
          return buildChain2(table, result)
        }
      },
    }
    return new Proxy({}, handler)
  }

  // Inner chain methods reuse the same result
  const buildChain2 = (
    table: string,
    result: {
      data: unknown
      error: unknown
      count?: number | null
    },
  ): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => resolve(result)
        }
        return (...args: unknown[]) => {
          calls.push({ table, method: String(prop), args })
          return buildChain2(table, result)
        }
      },
    }
    return new Proxy({}, handler)
  }

  const storageMock = {
    from: vi.fn().mockReturnValue({
      upload: vi.fn().mockResolvedValue({ data: {}, error: null }),
      download: vi.fn().mockResolvedValue({
        data: new Blob(['test']),
        error: null,
      }),
      remove: vi.fn().mockResolvedValue({ data: [], error: null }),
      createSignedUrl: vi.fn().mockResolvedValue({
        data: { signedUrl: 'https://example.com/signed' },
        error: null,
      }),
      getPublicUrl: vi.fn().mockReturnValue({
        data: { publicUrl: 'https://example.com/file.jpg' },
      }),
    }),
  }

  const supabase = {
    from: vi.fn().mockImplementation((table: string) => buildChain(table)),
    rpc: vi.fn().mockImplementation((fn: string) => buildChain(`rpc:${fn}`)),
    storage: storageMock,
    auth: {
      getUser: vi.fn(),
      // A user without a verified factor. requireAuth asks the auth server
      // for every AAL1 session (the step-up no longer hangs on the
      // NEXT_PUBLIC_REQUIRE_MFA flag); a test about the gate overrides this.
      mfa: { listFactors: vi.fn().mockResolvedValue(NO_VERIFIED_FACTORS) },
    },
  }

  return { supabase, enqueue, enqueueMany, reset, calls, findCall, findCalls }
}

// ============================================================
// Per-table Supabase mock
// ============================================================

export type TableMockResult = { data?: unknown; error?: unknown; count?: number | null }

/**
 * A table answer computed from the chain that asked: every builder call made
 * on that one chain (`.select()`, `.eq()`, `.in()`, ...), in order. For a
 * table the code reads in two shapes (one row by id, a list by `.in()`), so a
 * test answers by WHAT was asked instead of by the order of the reads. An
 * RPC's chain starts with the call itself, `{ method: 'rpc', args: [args] }`,
 * so calls of one function side by side are each answered by their own args.
 *
 * It may answer with a Promise, for a test that lets something else happen
 * while the statement is on its way (another request interleaved with it). A
 * plain answer resolves exactly as before, in the same tick.
 */
export type TableMockResolver = (
  chainCalls: { method: string; args: unknown[] }[],
) => TableMockResult | Promise<TableMockResult>

/**
 * A Supabase mock that answers per table instead of from one global FIFO
 * queue, so a test pins WHAT each table returns rather than the order the
 * code under test happens to query in (createQueuedMockSupabase breaks on
 * every reordering of unrelated reads).
 *
 * Each key holds either:
 *   - an array: one entry is consumed per awaited chain, and the last entry
 *     sticks once the others are used up;
 *   - a plain object: returned for every await (a constant);
 *   - a function (TableMockResolver): called on every await with the calls
 *     made on that chain, its return value (or what its Promise resolves
 *     to) is the answer.
 * A key with nothing set resolves `{ data: null, error: null }`.
 *
 * Tables are keyed by name ('suppliers'); RPCs by 'rpc:<name>'
 * ('rpc:get_next_arrival_number'). A value is consumed when the chain is
 * awaited, not when `from()` is called.
 *
 * `auth.getUser` is a vi.fn (unauthenticated by default). There is
 * deliberately no `auth.getClaims`: requireAuth's typeof guard then takes
 * the getUser path, so a test controls the user with
 * `supabase.auth.getUser.mockResolvedValue({ data: { user } })`, exactly as
 * with createQueuedMockSupabase.
 *
 * Usage:
 *   const { supabase, setTable, findCall, reset } = createTableMockSupabase()
 *   setTable('suppliers', { data: supplier })
 *   setTable('supplier_invoices', [{ data: null }, { data: created }])
 *   setTable('rpc:get_next_arrival_number', { data: 5 })
 */
export function createTableMockSupabase(
  initial: Record<string, TableMockResult | TableMockResult[] | TableMockResolver> = {},
) {
  const queues = new Map<string, Array<TableMockResult | TableMockResolver>>()

  /** Every chained builder call, in order: { table, method, args }. */
  const calls: { table: string; method: string; args: unknown[] }[] = []

  const setTable = (key: string, value: TableMockResult | TableMockResult[] | TableMockResolver) => {
    queues.set(key, Array.isArray(value) ? [...value] : [value])
  }

  type Answer = { data: unknown; error: unknown; count: number | null }
  const answerOf = (entry: TableMockResult | undefined): Answer => ({
    data: entry?.data ?? null,
    error: entry?.error ?? null,
    count: entry?.count ?? null,
  })

  const next = (key: string, chainCalls: { method: string; args: unknown[] }[]): Answer | Promise<Answer> => {
    const q = queues.get(key)
    const queued = q && q.length > 1 ? q.shift()! : q?.[0]
    const entry = typeof queued === 'function' ? queued(chainCalls) : queued
    return entry instanceof Promise ? entry.then(answerOf) : answerOf(entry)
  }

  // chainCalls: the calls made on this one chain since from()/rpc(), for a
  // resolver to read. A plain answer is handed to resolve in the same tick,
  // as it always was; only a resolver's Promise is waited for.
  const buildChain = (key: string, chainCalls: { method: string; args: unknown[] }[] = []): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
              const answer = next(key, chainCalls)
              if (answer instanceof Promise) return answer.then(resolve, reject)
              return resolve(answer)
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            chainCalls.push({ method: String(prop), args })
            return buildChain(key, chainCalls)
          }
        },
      },
    )

  /** Args of the first `method` call made against `table`, or undefined. */
  const findCall = (table: string, method: string): unknown[] | undefined =>
    calls.find((c) => c.table === table && c.method === method)?.args

  /** Args of every `method` call made against `table`. */
  const findCalls = (table: string, method: string): unknown[][] =>
    calls.filter((c) => c.table === table && c.method === method).map((c) => c.args)

  /**
   * First argument of every `method` call against `table`, in order: the
   * rows a test wants from `.insert()`/`.update()`/`.upsert()`, or the
   * projection of each `.select()`. Empty when the code never called it.
   */
  const payloads = (table: string, method: string): unknown[] =>
    findCalls(table, method).map((args) => args[0])

  /** Drop every table answer and recorded call, then re-apply `initial`. */
  const reset = () => {
    queues.clear()
    calls.length = 0
    for (const [key, value] of Object.entries(initial)) setTable(key, value)
  }
  reset()

  /**
   * Every table passed to `from()`, in order, so a test can assert a table
   * was never touched (or touched once) whatever the chain did after it.
   */
  const tables = (): string[] => supabase.from.mock.calls.map(([table]) => table)

  const supabase = {
    from: vi.fn((table: string) => buildChain(table)),
    // Recorded as method 'rpc' on key 'rpc:<name>', so findCall can read the
    // args, and first on its own chain, so a resolver can.
    rpc: vi.fn((name: string, args?: unknown) => {
      calls.push({ table: `rpc:${name}`, method: 'rpc', args: [args] })
      return buildChain(`rpc:${name}`, [{ method: 'rpc', args: [args] }])
    }),
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
      mfa: { listFactors: vi.fn().mockResolvedValue(NO_VERIFIED_FACTORS) },
    },
  }

  return { supabase, setTable, reset, calls, findCall, findCalls, payloads, tables }
}

/**
 * The tables with the view imported_entries added as the database derives it
 * (migration 20261214000500): the journal_entries of source_type 'import',
 * each with the mailed_file of its batch in sie_imports, null without one.
 * A view row reads every other column through its verifikat, so a test that
 * changes a verifikat changes the view too, and journal_entries itself gets
 * no mailed_file: a filter on the wrong table finds nothing. An sie_imports
 * row without mailed_file gets the column's default, false. For
 * createRowsMockSupabase.
 */
export function withImportedEntries(
  tables: Record<string, Record<string, unknown>[]>,
): Record<string, Record<string, unknown>[]> {
  const batches = new Map<unknown, Record<string, unknown>>()
  for (const batch of tables.sie_imports ?? []) {
    batch.mailed_file ??= false
    batches.set(batch.id, batch)
  }
  const imported = (tables.journal_entries ?? [])
    .filter((entry) => entry.source_type === 'import')
    .map((entry) => Object.create(entry, {
      mailed_file: { value: batches.get(entry.import_batch_id)?.mailed_file ?? null, enumerable: true },
    }) as Record<string, unknown>)
  return { ...tables, imported_entries: imported }
}

/**
 * createTableMockSupabase answering from rows: every read applies the chain's
 * eq/neq/in/lt/lte/gt/gte/is/contains/or/order/limit/range to the table's rows, so a door gets what
 * a real query would return whichever way it asks. For a test of a rule across
 * doors, where a queue of answers would pin each door's reads instead of what
 * it concludes. Writes are recorded in `writes` and answer with the row, or
 * with what `options.answerWrite` returns for them.
 */
export function createRowsMockSupabase(
  tables: Record<string, Record<string, unknown>[]>,
  writes: { table: string; method: string; row: unknown }[] = [],
  options: {
    /**
     * The answer to one write in place of the row (an error, or the rows an
     * `.update().select()` returns); undefined keeps the row. Called once the
     * write is recorded, when its chain is awaited: a row it adds to `tables`
     * lands between the reads before that write and the reads after it.
     */
    answerWrite?: (write: { table: string; method: string; row: unknown }) => TableMockResult | undefined
  } = {},
) {
  type Row = Record<string, unknown>
  // PostgREST's logic tree, as .or() takes it: 'a.lt.x,and(a.eq.x,id.gt.y)'.
  // The comparisons of the plain filters above; any other operator narrows
  // nothing, as .or() did here before it was read.
  const terms = (list: string): string[] => {
    const parts: string[] = []
    let depth = 0
    let start = 0
    for (let i = 0; i < list.length; i++) {
      if (list[i] === '(') depth++
      else if (list[i] === ')') depth--
      else if (list[i] === ',' && depth === 0) {
        parts.push(list.slice(start, i))
        start = i + 1
      }
    }
    parts.push(list.slice(start))
    return parts
  }
  const holds = (row: Row, term: string): boolean => {
    const group = /^(and|or)\((.*)\)$/.exec(term)
    if (group) return group[1] === 'and' ? terms(group[2]).every((t) => holds(row, t)) : anyOf(row, group[2])
    const [column, op] = term.split('.', 2)
    const value = term.slice(column.length + op.length + 2)
    const cell = row[column]
    if (op === 'eq') return String(cell) === value
    if (op === 'neq') return String(cell) !== value
    if (op === 'lt') return String(cell) < value
    if (op === 'lte') return String(cell) <= value
    if (op === 'gt') return String(cell) > value
    if (op === 'gte') return String(cell) >= value
    if (op === 'is') return value === 'null' ? (cell ?? null) === null : String(cell) === value
    // in.(a,b): IN, which a NULL fails.
    const inList = op === 'in' ? /^\((.*)\)$/.exec(value) : null
    if (inList) return (cell ?? null) !== null && inList[1].split(',').includes(String(cell))
    // not.is.null: IS NOT NULL.
    if (op === 'not' && value === 'is.null') return (cell ?? null) !== null
    // not.in.(a,b): NOT IN, which a NULL fails, as in SQL.
    const notIn = op === 'not' ? /^in\.\((.*)\)$/.exec(value) : null
    if (notIn) return (cell ?? null) !== null && !notIn[1].split(',').includes(String(cell))
    return true
  }
  const anyOf = (row: Row, list: string): boolean => terms(list).some((t) => holds(row, t))
  const answer = (rows: Row[], chain: { method: string; args: unknown[] }[]) => {
    let out = [...rows]
    let one = false
    let head = false
    // Every .order() so far, first key first, as SQL's ORDER BY a, b reads.
    const orders: { column: string; direction: number }[] = []
    for (const { method, args } of chain) {
      const [column, value] = args as [string, unknown]
      if (method === 'eq' && column.includes('.')) {
        // A filter on an embedded resource ('document.sha256_hash'): the row
        // carries the embed as a nested object.
        const [embed, field] = column.split('.') as [string, string]
        out = out.filter((row) => (row[embed] as Row | null | undefined)?.[field] === value)
      } else if (method === 'eq') out = out.filter((row) => row[column] === value)
      else if (method === 'neq') out = out.filter((row) => row[column] !== value)
      else if (method === 'in') out = out.filter((row) => (value as unknown[]).includes(row[column]))
      else if (method === 'not' && args[1] === 'in') {
        // .not(column, 'in', '(a,b)'): PostgREST's list form.
        const listed = String(args[2]).replace(/^\(|\)$/g, '').split(',')
        out = out.filter((row) => !listed.includes(String(row[column])))
      } else if (method === 'not' && args[1] === 'like' && /^[^%_]*%$/.test(String(args[2]))) {
        // .not(column, 'like', 'prefix%'): NOT LIKE, which a NULL fails. Any other pattern narrows nothing.
        const prefix = String(args[2]).slice(0, -1)
        out = out.filter((row) => (row[column] ?? null) !== null && !String(row[column]).startsWith(prefix))
      } else if (method === 'not' && args[1] === 'is' && args[2] === true) {
        // .not(column, 'is', true): IS NOT TRUE, which a NULL passes.
        out = out.filter((row) => row[column] !== true)
      } else if (method === 'not' && args[1] === 'is' && args[2] === null) {
        // .not(column, 'is', null): IS NOT NULL.
        out = out.filter((row) => (row[column] ?? null) !== null)
      }
      else if (method === 'lt') out = out.filter((row) => String(row[column]) < String(value))
      else if (method === 'lte') out = out.filter((row) => String(row[column]) <= String(value))
      else if (method === 'gt') out = out.filter((row) => String(row[column]) > String(value))
      else if (method === 'gte') out = out.filter((row) => String(row[column]) >= String(value))
      else if (method === 'is') out = out.filter((row) => (row[column] ?? null) === value)
      else if (method === 'contains') {
        const wanted = value as unknown[]
        out = out.filter((row) => Array.isArray(row[column]) && wanted.every((v) => (row[column] as unknown[]).includes(v)))
      } else if (method === 'or') {
        // A filter on an embedded resource ({ referencedTable }) is not read.
        const options = args[1] as { referencedTable?: string; foreignTable?: string } | undefined
        if (!options?.referencedTable && !options?.foreignTable) out = out.filter((row) => anyOf(row, String(column)))
      } else if (method === 'order') {
        const direction = (args[1] as { ascending?: boolean } | undefined)?.ascending === false ? -1 : 1
        if (orders.length === 0) {
          out.sort((a, b) => (String(a[column]) < String(b[column]) ? -1 : 1) * direction)
        } else {
          // A later key only breaks the ties of the earlier ones.
          const keys = [...orders, { column, direction }]
          out.sort((a, b) => {
            for (const key of keys) {
              const x = String(a[key.column])
              const y = String(b[key.column])
              if (x !== y) return (x < y ? -1 : 1) * key.direction
            }
            return 0
          })
        }
        orders.push({ column, direction })
      } else if (method === 'limit') out = out.slice(0, Number(args[0]))
      else if (method === 'range') out = out.slice(Number(args[0]), Number(args[1]) + 1)
      else if (method === 'single' || method === 'maybeSingle') one = true
      else if (method === 'select' && (args[1] as { head?: boolean } | undefined)?.head) head = true
    }
    if (head) return { data: null, error: null, count: out.length }
    return one ? { data: out[0] ?? null, error: null } : { data: out, error: null, count: out.length }
  }
  const initial: Record<string, TableMockResolver> = {}
  for (const [table, rows] of Object.entries(tables)) {
    initial[table] = (chain) => {
      const write = chain.find(({ method }) => ['insert', 'upsert', 'update', 'delete'].includes(method))
      if (!write) return answer(rows, chain)
      const row = write.args[0]
      const recorded = { table, method: write.method, row }
      writes.push(recorded)
      const answered = options.answerWrite?.(recorded)
      if (answered) return answered
      if (write.method === 'insert' || write.method === 'upsert') {
        const added = { id: `new-${writes.length}`, ...(row as Row) }
        rows.push(added)
        return { data: added, error: null }
      }
      return { data: row as Row, error: null }
    }
  }
  return createTableMockSupabase(initial)
}

/**
 * The RPC withApiV1 (and the MCP retry key) makes to claim an Idempotency-Key
 * before the write runs (src/lib/api/idempotency.ts). It is the wrapper's
 * bookkeeping of the key, not a write of the route under test, so an
 * assertion that reads "the route wrote nothing" off "no rpc was called"
 * leaves it out.
 */
export const IDEMPOTENCY_CLAIM_RPC = 'claim_idempotency_key'

/**
 * A recorded call that is the idempotency claim, in each shape the mocks
 * record an rpc: createTableMockSupabase on table 'rpc:<name>'; hand-rolled
 * per-test clients on table 'rpc' with the name as the method, or as the
 * first argument.
 */
export function isIdempotencyClaim(call: { table: string; method?: string; args?: unknown[] }): boolean {
  return (
    call.table === `rpc:${IDEMPOTENCY_CLAIM_RPC}` ||
    call.method === IDEMPOTENCY_CLAIM_RPC ||
    ((call.table === 'rpc' || call.method === 'rpc') && call.args?.[0] === IDEMPOTENCY_CLAIM_RPC)
  )
}

/** The `rpc` calls a route made itself: every call but the idempotency claim. */
export function routeRpcCalls(rpc: { mock: { calls: unknown[][] } }): unknown[][] {
  return rpc.mock.calls.filter(([name]) => name !== IDEMPOTENCY_CLAIM_RPC)
}

/**
 * The read RPCs a route's preview reaches: STABLE SQL that writes nothing, so
 * "the route wrote nothing" leaves them out too. expense_claim_bank_payments
 * is which utlägg a bank payment holds, expense_claims_paid_by_own_verifikat
 * which their own verifikat pays (lib/salary/expense-claim-payout-state.ts),
 * get_entries_with_account_lines the verifikat the duplicate check compares
 * with (lib/transactions/booking-duplicate-detection.ts), and
 * expense_payout_already_booked an older one that has repaid the utlägg
 * (lib/expenses/payout-duplicate.ts).
 */
export const ROUTE_READ_RPCS: ReadonlySet<string> = new Set([
  'expense_claim_bank_payments',
  'expense_claims_paid_by_own_verifikat',
  'get_entries_with_account_lines',
  'expense_payout_already_booked',
])

/** A recorded rpc call that only reads, in the hand-rolled shape (name first). */
export function isRouteReadRpc(call: { args?: unknown[] }): boolean {
  return ROUTE_READ_RPCS.has(String(call.args?.[0]))
}

/** The `rpc` calls a route made that could write: no idempotency claim, no read. */
export function routeWriteRpcCalls(rpc: { mock: { calls: unknown[][] } }): unknown[][] {
  return routeRpcCalls(rpc).filter(([name]) => !ROUTE_READ_RPCS.has(String(name)))
}

/**
 * The company_members read keepRowsOfCurrentMembers makes before a
 * Skatteverket token row may serve a company
 * (src/extensions/general/skatteverket/lib/resolve-auth.ts), answering that
 * each of `userIds` is a member of every company the read asks about. For a
 * hand-rolled stub whose token owners are all still in their company.
 */
export function companyMembersChain(userIds: readonly string[]) {
  let companyIds: string[] = []
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'order', 'range']) chain[method] = vi.fn(() => chain)
  chain.in = vi.fn((_column: string, ids: string[]) => {
    companyIds = ids
    return chain
  })
  chain.then = (resolve: (value: unknown) => void) =>
    resolve({ data: companyIds.flatMap((company_id) => userIds.map((user_id) => ({ company_id, user_id }))), error: null })
  return chain
}

// ============================================================
// Paging Supabase mock
// ============================================================

/** PostgREST's max-rows: what one request returns without a smaller window. */
export const POSTGREST_MAX_ROWS = 1000

export interface PagedMockOptions {
  /**
   * Sort each read by its `.order()` columns the way Postgres pages it: rows
   * that tie on every ordered column (every row, when nothing is ordered)
   * come back in another order on each page, as the sort under each LIMIT
   * and OFFSET returns them. A read paged without a total order then reads
   * some rows twice and others never, as in production. Off, rows come back
   * in seed order whatever the read orders by.
   */
  sortLikePostgres?: boolean
}

/** Where a tied row lands on the page that starts at `offset`. */
function tieRank(index: number, offset: number): number {
  let h = Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(offset + 1, 0x85ebca77)
  h ^= h >>> 15
  h = Math.imul(h, 0x2c1b3c6d)
  h ^= h >>> 12
  return h >>> 0
}

interface MockOrder {
  column: string
  ascending: boolean
  /** Postgres's default: nulls first when descending, last when ascending. */
  nullsFirst: boolean
}

/** Two values in one order column, as Postgres compares them. */
export function compareLikePostgres(x: unknown, y: unknown, { ascending, nullsFirst }: MockOrder): number {
  const xNull = x === null || x === undefined
  const yNull = y === null || y === undefined
  if (xNull || yNull) return xNull === yNull ? 0 : xNull === nullsFirst ? -1 : 1
  let c: number
  if (typeof x === 'number' && typeof y === 'number') c = x - y
  else {
    const [a, b] = [String(x), String(y)]
    c = a < b ? -1 : a > b ? 1 : 0
  }
  return ascending ? c : -c
}

function sortedLikePostgres(rows: unknown[], orders: MockOrder[], offset: number): unknown[] {
  return rows
    .map((row, index) => ({ row: row as Record<string, unknown>, tie: tieRank(index, offset) }))
    .sort((a, b) => {
      for (const order of orders) {
        const c = compareLikePostgres(a.row[order.column], b.row[order.column], order)
        if (c !== 0) return c
      }
      return a.tie - b.tie
    })
    .map((r) => r.row)
}

/**
 * A Supabase mock that pages like PostgREST, for "more than 1,000 rows"
 * tests: a read returns at most POSTGREST_MAX_ROWS rows, `.range(from, to)`
 * picks the window and `.limit(n)` shortens it. A read that neither pages nor
 * aggregates therefore sees only the first 1,000 rows, as in production.
 *
 * Each table (or 'rpc:<name>') holds its full row set; filters are recorded
 * but not applied, so a test seeds only the rows the filters would return.
 * `.single()` / `.maybeSingle()` answer the first row, a `head: true` select
 * answers the count, and writes resolve with no data. A table with nothing
 * seeded reads as empty. `{ sortLikePostgres: true }` also orders each read
 * (PagedMockOptions).
 */
export function createPagedMockSupabase(tables: Record<string, unknown[]> = {}, options: PagedMockOptions = {}) {
  const calls: { table: string; method: string; args: unknown[] }[] = []

  const buildChain = (key: string): unknown => {
    let from = 0
    let to: number | null = null
    let limit: number | null = null
    let single: 'single' | 'maybeSingle' | null = null
    let head = false
    let write = false
    const orders: MockOrder[] = []

    const resolve = () => {
      const seeded = tables[key] ?? []
      const rows = options.sortLikePostgres ? sortedLikePostgres(seeded, orders, from) : seeded
      if (write) return { data: null, error: null, count: null }
      if (head) return { data: null, error: null, count: rows.length }
      if (single) {
        const row = rows[0] ?? null
        if (!row && single === 'single') return { data: null, error: { code: 'PGRST116', message: 'no rows' }, count: null }
        return { data: row, error: null, count: null }
      }
      let end = to === null ? from + POSTGREST_MAX_ROWS : to + 1
      if (limit !== null) end = Math.min(end, from + limit)
      end = Math.min(end, from + POSTGREST_MAX_ROWS)
      return { data: rows.slice(from, end), error: null, count: rows.length }
    }

    const chain: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (onFulfilled: (v: unknown) => unknown) => Promise.resolve(resolve()).then(onFulfilled)
          }
          return (...args: unknown[]) => {
            const method = String(prop)
            calls.push({ table: key, method, args })
            if (method === 'range') {
              from = Number(args[0])
              to = Number(args[1])
            } else if (method === 'limit') {
              limit = Number(args[0])
            } else if (method === 'order') {
              const how = args[1] as
                | { ascending?: boolean; nullsFirst?: boolean; foreignTable?: string; referencedTable?: string }
                | undefined
              const ascending = how?.ascending !== false
              if (!how?.foreignTable && !how?.referencedTable) {
                orders.push({ column: String(args[0]), ascending, nullsFirst: how?.nullsFirst ?? !ascending })
              }
            } else if (method === 'single' || method === 'maybeSingle') {
              single = method
            } else if (method === 'select') {
              head = (args[1] as { head?: boolean } | undefined)?.head === true
            } else if (['insert', 'update', 'upsert', 'delete'].includes(method)) {
              write = true
            }
            return chain
          }
        },
      },
    )
    return chain
  }

  /** Args of every `method` call made against `table`. */
  const findCalls = (table: string, method: string): unknown[][] =>
    calls.filter((c) => c.table === table && c.method === method).map((c) => c.args)

  const supabase = {
    from: vi.fn((table: string) => buildChain(table)),
    rpc: vi.fn((name: string, args?: unknown) => {
      calls.push({ table: `rpc:${name}`, method: 'rpc', args: [args] })
      return buildChain(`rpc:${name}`)
    }),
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
      mfa: { listFactors: vi.fn().mockResolvedValue(NO_VERIFIED_FACTORS) },
    },
  }

  return { supabase, calls, findCalls }
}

/** `count` rows built by `make(i)`: seed data for createPagedMockSupabase. */
export function manyRows<T>(count: number, make: (i: number) => T): T[] {
  return Array.from({ length: count }, (_, i) => make(i))
}

export function makeCategorizationTemplate(
  overrides: Partial<CategorizationTemplate> = {}
): CategorizationTemplate {
  return {
    id: nextId(),
    user_id: 'user-1',
    company_id: 'company-1',
    counterparty_name: 'telia',
    counterparty_aliases: ['telia sverige ab'],
    debit_account: '6200',
    credit_account: '1930',
    vat_treatment: 'standard_25',
    vat_account: '2641',
    category: 'expense_telecom',
    occurrence_count: 5,
    confidence: 0.7,
    last_seen_date: '2024-06-15',
    source: 'user_approved',
    line_pattern: null,
    is_active: true,
    mode: 'propose',
    corrections: 0,
    paused_at: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-06-15T00:00:00Z',
    ...overrides,
  }
}

export function makeSIEVoucher(
  overrides: Partial<Omit<SIEVoucher, 'lines'>> & { lines?: SIETransactionLine[] } = {}
): SIEVoucher {
  return {
    series: 'A',
    number: 1,
    date: new Date(2024, 5, 15), // June 15, 2024
    description: 'Faktura',
    lines: [
      { account: '1930', amount: -1000 },
      { account: '6200', amount: 800 },
      { account: '2641', amount: 200 },
    ],
    ...overrides,
  }
}

// ============================================================
// Extension routes
// ============================================================

/**
 * An extension route as a test calls it. ApiRouteDefinition is a union: a
 * context route's handler takes the dispatcher's ctx, a skipAuth or
 * skipCompanyContext handler takes none. A test knows which route it holds
 * and calls the handler the way the dispatcher would.
 */
export interface TestExtensionRoute {
  method: string
  path: string
  skipAuth?: boolean
  skipCompanyContext?: boolean
  requireWrite?: boolean
  requireAdmin?: boolean
  handler: (request: Request, ctx?: ExtensionContext) => Promise<Response>
}

export function testRoutes(extension: Extension): TestExtensionRoute[] {
  return (extension.apiRoutes ?? []) as TestExtensionRoute[]
}


// ============================================================
// Payment files: the paying account
// ============================================================

/**
 * A Swedish IBAN at a bank, told by its three-digit bank code, over a made-up
 * account number. The check digits are worked out here (ISO 7064 mod 97-10,
 * SE as 2814), so no valid account number is written in a test
 * (check:guards, identity-in-tests).
 */
export function makeSwedishIban(bankCode: string, accountNumber = '1234567890'): string {
  const bban = `${bankCode}${accountNumber.padStart(17, '0')}`
  const checkDigits = 98 - Number(BigInt(`${bban}281400`) % BigInt(97))
  return `SE${String(checkDigits).padStart(2, '0')}${bban}`
}

/**
 * A cash account as the payment-file rule reads it (lib/payments/
 * paying-account.ts: id, name, ledger, currency, enabled, both IBANs, BIC,
 * clearing, bank name and the bank connection). Defaults to the seeded
 * primary 1930 without an IBAN of its own.
 */
export function makePayingCashAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ca-1930',
    name: 'Företagskonto (SEK)',
    ledger_account: '1930',
    currency: 'SEK',
    enabled: true,
    is_primary: true,
    kind: 'bank' as 'bank' | 'card',
    iban: null as string | null,
    payee_iban: null as string | null,
    bic: null as string | null,
    clearing_number: null as string | null,
    bank_name: null as string | null,
    bank_connection_id: null as string | null,
    bank_connection: null as { bank_name: string | null; bic: string | null } | null,
    ...overrides,
  }
}

/**
 * The two reads a pain.001 makes for its paying account, for a
 * createQueuedMockSupabase queue: the primary, then every cash account. With
 * no accounts given, the company's only account is the seeded 1930 without
 * an IBAN, which pays from the settings IBAN as before accounts carried one.
 */
export function payingAccountReads(
  accounts: Array<ReturnType<typeof makePayingCashAccount>> = [makePayingCashAccount()],
): TableMockResult[] {
  const primary = accounts.find((a) => a.is_primary) ?? null
  return [
    { data: primary && { id: primary.id, ledger_account: primary.ledger_account, enabled: primary.enabled, currency: primary.currency } },
    { data: accounts.filter((a) => a.kind === 'bank') },
  ]
}

/**
 * A createTableMockSupabase answer for cash_accounts that serves the three
 * reads of the paying-account rule by what the chain asked: the primary
 * (is_primary), the enabled SEK listing (enabled), or every account.
 */
export function payingCashAccountsTable(
  accounts: Array<ReturnType<typeof makePayingCashAccount>>,
): TableMockResolver {
  return (chain) => {
    const eqs = chain.filter((c) => c.method === 'eq')
    const columns = eqs.map((c) => c.args[0])
    const kind = eqs.find((c) => c.args[0] === 'kind')?.args[1]
    const scoped = kind ? accounts.filter((a) => a.kind === kind) : accounts
    if (columns.includes('is_primary')) return { data: scoped.find((a) => a.is_primary) ?? null }
    if (columns.includes('enabled')) {
      return { data: scoped.filter((a) => a.enabled && a.currency === 'SEK') }
    }
    return { data: scoped }
  }
}
