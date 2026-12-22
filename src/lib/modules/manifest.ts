/**
 * Module manifest: the single declaration of Accounted's building blocks.
 *
 * A module is a named slice of the product that the API, the agents and
 * (later) a company's own module choice can address as a unit. Everything
 * that needs to know "which module is this?" resolves from this list
 * (./resolve.ts): the operation registry (by operation id prefix), the v1
 * REST surface and its OpenAPI tags (by path), and the boundary ratchet
 * (by src/lib folder), and the per-company capabilities (./capabilities.ts),
 * which group the modules into packages (./packages.ts). The menu and MCP's
 * tools/list read those capabilities to hide a package a company does not
 * have, and the start doors of a package that is switched off refuse
 * (./package-doors.ts); a company without a profile or a switch has every
 * package on, so nothing it sees or calls has changed.
 *
 * Two kinds:
 *   - kernel: always present. The ledger and the platform it runs on. A
 *     kernel never imports a block (the ratchet in
 *     __tests__/boundary.test.ts counts the edges that exist today and fails
 *     when one is added).
 *   - block: optional by design. A block may import the kernel, shared
 *     infrastructure (INFRA_LIB_FOLDERS) and the blocks it names in
 *     `dependsOn` or `uses`, nothing else.
 *
 * Layers order the modules so code dependencies only point down: kernel,
 * foundation, integration, process, composite, surface (MODULE_LAYERS).
 * `dependsOn` and `uses` together form an acyclic graph that never points to
 * a higher layer (__tests__/manifest.test.ts). `dependsOn` is a product
 * dependency (the module needs the other present: the capabilities report
 * passes an absence on); `uses` is a code dependency only, so declaring one
 * never changes what a company can use.
 *
 * Ids are published (OpenAPI tags and `x-module`), marked `x-experimental`
 * until the per-company module switch settles the boundaries; until then a
 * module may still be split or renamed. After that: add modules, never rename
 * one. `jurisdictions` stays internal until a second country exists. See
 * README.md in this folder.
 */
import type { CapabilityKey } from '@/lib/entitlements/keys'

export const MODULE_IDS = [
  'platform',
  'ledger',
  'transactions',
  'bank-feed',
  'invoicing',
  'supplier-invoices',
  'payments',
  'payroll',
  'expenses',
  'vat',
  'assets',
  'year-end',
  'inbox',
  'collections',
  'pos',
  'spend',
  'webshop',
  'skatteverket',
  'deadlines',
  'import',
  'parties',
  'corporate',
  'capital',
  'formation',
  'agent',
  'byra',
] as const

export type ModuleId = (typeof MODULE_IDS)[number]

export type ModuleKind = 'kernel' | 'block'

/**
 * The layers, lowest first. A module's `dependsOn` and `uses` name modules in
 * its own layer or a lower one, never a higher one:
 *   - kernel: the ledger and the platform (every kernel module, nothing else).
 *   - foundation: what most blocks build on: bank transactions and their
 *     matching, documents, VAT rules, parties, the deadline calendar.
 *   - integration: money movement and the outside services: payments, the
 *     bank feed, Skatteverket.
 *   - process: one business process each: invoicing, supplier invoices,
 *     payroll, expenses, assets, collections, point of sale, webshop.
 *   - composite: work across processes: import and migration, year-end.
 *   - surface: what reads across everything for a person or an agent: the AI
 *     agent, the accounting firm tools.
 */
export const MODULE_LAYERS = ['kernel', 'foundation', 'integration', 'process', 'composite', 'surface'] as const

export type ModuleLayer = (typeof MODULE_LAYERS)[number]

export interface ModuleDefinition {
  /** Kebab-case, stable, public (OpenAPI tag name and `x-module`). */
  readonly id: ModuleId
  readonly kind: ModuleKind
  /** English display name. */
  readonly name: string
  /** Swedish product name. */
  readonly nameSv: string
  /** One English sentence for the API docs (the OpenAPI tag description). */
  readonly summary: string
  /**
   * The other modules this one needs present and may import. The kernel is
   * implicit for a block (every block may import it); a kernel lists only
   * kernels, never a block.
   */
  readonly dependsOn: readonly ModuleId[]
  /** Where the module sits in MODULE_LAYERS; `kernel` exactly for the kernel kind. */
  readonly layer: ModuleLayer
  /**
   * Blocks whose code this module may import without needing them present:
   * a code dependency with no product meaning, unlike `dependsOn`. A kernel
   * uses no block.
   */
  readonly uses: readonly ModuleId[]
  /**
   * Folders under src/lib this module owns. A path with a slash claims a
   * subfolder of a folder another module owns (`bokslut/assets`); the
   * longest claim wins.
   */
  readonly libFolders: readonly string[]
  /** Operation id prefixes (the part before the first dot) this module owns. */
  readonly operationPrefixes: readonly string[]
  /**
   * v1 path claims: the first segment after `/api/v1/companies/{companyId}/`
   * (or after `/api/v1/` for a route outside a company). A longer claim with
   * `:param` placeholders carves a sub-path out of another module's segment
   * (`fiscal-periods/:id/arsredovisning`); the longest claim wins.
   */
  readonly v1Segments: readonly string[]
  /** The paid capability (lib/entitlements/keys.ts) that gates the module, where one clearly does. */
  readonly capability?: CapabilityKey
  /** ISO 3166-1 alpha-2 codes whose law the module encodes; empty when country-neutral. */
  readonly jurisdictions: readonly string[]
}

const SE = ['SE'] as const

const DEFINITIONS: readonly ModuleDefinition[] = [
  {
    id: 'platform',
    kind: 'kernel',
    name: 'Platform',
    nameSv: 'Plattform',
    summary:
      'Identity, API keys, service accounts, company discovery and creation, async operation polling, staged operations and their approval, webhooks and health: what every other module runs on.',
    dependsOn: [],
    layer: 'kernel',
    uses: [],
    libFolders: ['auth', 'webhooks', 'service-accounts'],
    // packages: a company's package switches and their status (lib/operations/packages.ts).
    operationPrefixes: ['packages'],
    // capabilities: the per-company module report (lib/modules/capabilities.ts).
    v1Segments: [
      'health',
      'api-key',
      'companies',
      'capabilities',
      'packages',
      'operations',
      'pending-operations',
      'webhooks',
      'webhook-deliveries',
      'service-accounts',
    ],
    jurisdictions: [],
  },
  {
    id: 'ledger',
    kind: 'kernel',
    name: 'Ledger',
    nameSv: 'Bokföring',
    summary:
      'Double-entry bookkeeping under Bokföringslagen: journal entries and corrections, the chart of accounts, fiscal periods and locks, opening balances, dimensions, the bank and cash account register, the document archive, company settings and the statutory reports read from the ledger.',
    dependsOn: ['platform'],
    layer: 'kernel',
    uses: [],
    libFolders: [
      'bookkeeping',
      // Ägarskuld: the company's debt to its owner on 2893 and the kontoförd
      // ränta booked on it. Payroll's AGI reads it (FK492/FK496), so it sits
      // below payroll; it reads the SLR table (year-end) and the owner loan
      // balances (capital), recorded in the boundary baseline.
      'owner-debt',
      // The purchase-category list (what was bought) and its proposal: the
      // jurisdiction-neutral category key every booking carries, read by the
      // inbox, the ledger's analysis and later the posting port.
      'categories',
      'core',
      'company',
      'invariants',
      'reports',
      'export',
      'dimensions',
      'documents',
      // BankID signing of archived documents (TIC behind a port): the signed
      // copy and evidence package are archive documents, and the year-end
      // block's board signatures build on it, so it sits beside documents.
      'signing',
      // Arrivals: how every document, bank page and file entered the books,
      // with the original kept (BFL 7 kap). Written by the blocks' doors,
      // read with the archive, so it sits beside documents.
      'intake',
      'processing-history',
      // The decision log behind each booking proposal (suggestion_log): part of
      // the company's bookkeeping (privacy policy section 5) and read by the
      // behandlingshistorik, so it sits with the ledger, not with one block.
      'suggestion-log',
      // Why each link to a verifikat exists (link basis): stamped by every
      // block that links records to the books and read with the voucher, so
      // it sits with the ledger beside the decision log.
      'links',
      // The bank and cash account register (BAS 19xx plus verifikationsserie)
      // exists without any bank feed and is read by the engine itself and by
      // five blocks.
      'cash-accounts',
      // Giro number formats and the Luhn checksum: lib/invariants builds on them.
      'bankgiro',
      // The booking template catalogue (packs/*.yaml) behind bookkeeping templates.
      'packs',
      // Defined measures: figures read off the statutory reports and their
      // registers, each equal to its report (lib/measures).
      'measures',
      // The posting port (Phase 2): every posting's business event and the
      // ledger adapter in front of the engine. Kernel, beside the engine it
      // fronts; blocks post through it.
      'posting',
      // Budgets per resultatkonto, month and dimension, compared with the
      // books (accounted#134): read beside the resultatrapport.
      'budgets',
    ],
    operationPrefixes: [
      'journal-entries',
      'accounts',
      'fiscal-periods',
      'opening-balances',
      'audit-trail',
      'reports',
      'dimensions',
      'dimension-rules',
      'documents',
      // BankID signing of archived documents (lib/operations/signing-requests.ts).
      'signing-requests',
      'settings',
      'cash-accounts',
      'measures',
      // The unexplained queue (lib/unexplained, infrastructure): expected-zero
      // checks over the ledger and the blocks that feed it, read-only.
      'unexplained',
      // Periodiseringar (lib/bookkeeping/accruals): re-planning a schedule.
      'accrual-schedules',
      // The purchase-category taxonomy and its usual BAS accounts: reference data.
      'purchase-categories',
      'budgets',
      // The liquidity forecast and its rows (lib/forecast, a composition
      // layer): a report read from the ledger and the blocks, in the always-on
      // Bokföring package like the other reports.
      'cash-forecast',
      'cash-forecast-rows',
      // Riksbanken's rate for a currency and day (lib/currency, shared): the
      // rate the books translate foreign amounts at, read on its own.
      'exchange-rates',
    ],
    v1Segments: [
      'journal-entries',
      'voucher-gap-explanations',
      'accounts',
      'fiscal-periods',
      'audit-trail',
      'reports',
      'dimensions',
      'documents',
      'signing-requests',
      'settings',
      'compliance',
      'cash-accounts',
      'measures',
      'unexplained',
      'accrual-schedules',
      'purchase-categories',
      'budgets',
      'cash-forecast',
      'cash-forecast-rows',
    ],
    jurisdictions: SE,
  },
  {
    id: 'transactions',
    kind: 'block',
    name: 'Bank transactions',
    nameSv: 'Banktransaktioner',
    summary:
      'Bank transactions and their booking: categorization rules, suggestions, matching against invoices and bank reconciliation.',
    dependsOn: [],
    layer: 'foundation',
    // vat: a reverse charge booked in bulk reads its box off the seller (vat/reverse-charge-box).
    uses: ['deadlines', 'inbox', 'vat'],
    libFolders: ['transactions', 'rules', 'booking-review', 'reconciliation'],
    // counterparty-templates: the learned booking rules (lib/rules).
    operationPrefixes: ['transactions', 'counterparty-templates'],
    v1Segments: ['transactions', 'reconciliation'],
    jurisdictions: SE,
  },
  {
    id: 'bank-feed',
    kind: 'block',
    name: 'Bank feed',
    nameSv: 'Bankkoppling',
    summary:
      'Reading the company bank through PSD2 aggregators and Open Payments, and the sync that turns it into transactions.',
    dependsOn: ['transactions'],
    layer: 'integration',
    uses: [],
    libFolders: ['bank-feed', 'bank-sync', 'feed-sync'],
    operationPrefixes: ['bank-feed'],
    v1Segments: ['bank-feed', 'bank-connections'],
    capability: 'bank_sync',
    jurisdictions: SE,
  },
  {
    id: 'invoicing',
    kind: 'block',
    name: 'Invoicing',
    nameSv: 'Fakturering',
    summary:
      'Customer invoices from draft to paid or credited, quotes and sales orders, the customer and article registers, and Peppol e-invoicing.',
    dependsOn: [],
    layer: 'process',
    // webshop: a kontantfaktura may be paid to an account a webshop store
    // books a payment method to, and one made from an order defaults to it
    // (lib/invoices/paid-at-issue.ts, paid-at-issue-accounts.ts). Code only:
    // a company without webshop stores pays it to 19xx or 1686.
    // deadlines: a ROT/RUT or grön teknik begäran's last day is the deadline
    // calendar's rot_rut_begaran date (tax/deadline-config.ts).
    // parties: whether two company names are the same (parties/registry-name.ts),
    // before a webshop order's VAT number goes on a customer. Code only.
    uses: ['deadlines', 'parties', 'payments', 'transactions', 'vat', 'webshop'],
    libFolders: ['invoices', 'customers', 'articles', 'sales-orders', 'customer-loss'],
    operationPrefixes: ['invoices', 'invoice-designs', 'peppol', 'customers', 'articles', 'recurring-invoice-schedules'],
    v1Segments: ['invoices', 'invoice-designs', 'customers', 'articles', 'peppol', 'setoffs', 'recurring-invoice-schedules'],
    jurisdictions: SE,
  },
  {
    id: 'supplier-invoices',
    kind: 'block',
    name: 'Supplier invoices',
    nameSv: 'Leverantörsfakturor',
    summary:
      'Accounts payable: the supplier register and received supplier invoices with attest, booking, crediting and payment marking.',
    dependsOn: [],
    layer: 'process',
    uses: ['bank-feed', 'expenses', 'payments', 'vat'],
    libFolders: ['supplier-invoices', 'suppliers'],
    operationPrefixes: ['supplier-invoices', 'suppliers'],
    v1Segments: ['supplier-invoices', 'suppliers'],
    jurisdictions: SE,
  },
  {
    id: 'payments',
    kind: 'block',
    name: 'Payments',
    nameSv: 'Betalningar',
    summary:
      'Paying suppliers: payment files, bank payment orders signed with BankID, signing links, payee verification and Bankgiro lookups.',
    // Payment orders go through the bank connection. Supplier invoices and
    // payroll pay through this block, so it sits below them and needs
    // neither present (2026-10-19 module layers; one package with
    // supplier invoices, so a company never has one without the other).
    dependsOn: ['bank-feed'],
    layer: 'integration',
    // A payment order's own debit asks whether a block (Spärr) holds what it would book.
    uses: ['deadlines', 'skatteverket', 'transactions', 'vat'],
    libFolders: ['payments'],
    operationPrefixes: [
      'payments',
      'payment-orders',
      'supplier-payment-batches',
      'supplier-payees',
      'payment-signing-links',
    ],
    v1Segments: ['payment-orders', 'payments', 'supplier-payment-batches'],
    jurisdictions: SE,
  },
  {
    id: 'payroll',
    kind: 'block',
    name: 'Payroll',
    nameSv: 'Lön',
    summary:
      'Swedish payroll: the employee register, salary runs from calculation to booking, payslips, payment files and the arbetsgivardeklaration (AGI).',
    dependsOn: [],
    layer: 'process',
    uses: ['deadlines', 'payments', 'transactions'],
    libFolders: ['salary'],
    operationPrefixes: ['salary-runs', 'employees', 'agi-filings', 'salary'],
    v1Segments: ['employees', 'salary-runs', 'salary'],
    jurisdictions: SE,
  },
  {
    id: 'expenses',
    kind: 'block',
    name: 'Expenses',
    nameSv: 'Utlägg',
    summary: 'Expense claims (utlägg) and mileage allowances, paid out directly or through a salary run.',
    // expense_claims.employee_id references employees: a claim belongs to an employee.
    dependsOn: ['payroll'],
    layer: 'process',
    // An employee's utlägg is paid through the bank like a salary (lib/expenses/bank-payment.ts).
    uses: ['payments', 'transactions', 'vat'],
    libFolders: ['expenses', 'mileage'],
    operationPrefixes: ['expense-claims', 'mileage-trips'],
    v1Segments: ['expense-claims', 'mileage-trips'],
    jurisdictions: SE,
  },
  {
    id: 'vat',
    kind: 'block',
    name: 'VAT',
    nameSv: 'Moms',
    summary: 'VAT treatments and declaration boxes, VAT settlement booking and the record of filed VAT periods.',
    // A VAT period's due date comes from the deadline calendar (tax/deadline-config).
    dependsOn: ['deadlines'],
    layer: 'foundation',
    uses: ['parties'],
    libFolders: ['vat'],
    operationPrefixes: ['vat', 'vat-filings', 'vat-check-reviews', 'vat-momsredovisning-marks', 'vat-registrations'],
    v1Segments: ['vat'],
    jurisdictions: SE,
  },
  {
    id: 'assets',
    kind: 'block',
    name: 'Fixed assets',
    nameSv: 'Anläggningstillgångar',
    summary:
      'The fixed asset register (anläggningsregister): acquisition, depreciation schedules, tax depreciation and disposal.',
    dependsOn: [],
    layer: 'process',
    uses: [],
    libFolders: ['bokslut/assets'],
    // Nedskrivning, component replacement, a building's tax plan, the split
    // at the transition to K3 (lib/operations/k3.ts).
    operationPrefixes: ['assets'],
    v1Segments: ['assets'],
    jurisdictions: SE,
  },
  {
    id: 'year-end',
    kind: 'block',
    name: 'Year-end and annual report',
    nameSv: 'Bokslut och årsredovisning',
    summary:
      'The bokslut workspace (accruals, reserves, tax provision, readiness) and the årsredovisning with its signatures and iXBRL.',
    dependsOn: ['assets'],
    layer: 'composite',
    // inbox: commitments (lib/commitments) shares the agreement store, its
    // schedule dates and its Viktiga datum sync with the Arkiv pipeline.
    // corporate: the årsredovisning checks the aktiekapital note's share count
    // against the aktiebok, when the company keeps one (bolaget/reconcile.ts).
    // deadlines: the årsredovisning warns against the årsstämma limit the
    // deadline calendar counts (tax/annual-report-deadlines.ts).
    uses: ['import', 'inbox', 'parties', 'payroll', 'transactions', 'corporate', 'deadlines'],
    // commitments: agreements, ställda säkerheter and eventualförpliktelser,
    // the group structure (Bolaget, behind BOLAGET_COMPANY_IDS).
    libFolders: ['bokslut', 'commitments'],
    // The K3 year-end doors (lib/operations/k3.ts): the transition to K3,
    // the deferred tax inputs and the 18.7 model.
    // tax-loss-carryforwards: the underskottsregister (lib/bokslut/loss-carryforward).
    // inventory-counts: the year-end stock count (lib/bokslut/stock-count,
    // Bolaget, behind BOLAGET_COMPANY_IDS); session routes and MCP only.
    // accruals-proposal: the year-end accruals of a period (lib/bokslut/accruals).
    operationPrefixes: [
      'arsredovisning',
      'accruals-proposal',
      'k3-transition',
      'deferred-tax',
      'accounting-policies',
      'tax-loss-carryforwards',
      'agreements',
      'securities',
      'group-links',
      'inventory-counts',
    ],
    v1Segments: [
      'fiscal-periods/:id/arsredovisning',
      'fiscal-periods/:id/accruals-proposal',
      'fiscal-periods/:id/deferred-tax',
      'k3-transition',
      'accounting-policies',
      'tax-loss-carryforwards',
      'agreements',
      'agreement-obligations',
      'securities',
      'group-links',
    ],
    jurisdictions: SE,
  },
  {
    id: 'inbox',
    kind: 'block',
    name: 'Inbox and archive',
    nameSv: 'Inkorg och arkiv',
    summary:
      'Incoming documents: the inbox, reading and extracting documents, the document graph archive, mail search and the receipt hunt that finds missing underlag.',
    dependsOn: [],
    layer: 'foundation',
    // vat: the reading's seller country asks lib/vat/seller-country.ts.
    uses: ['parties', 'vat'],
    libFolders: [
      'arkiv',
      // The new Inkorg page's rollout flag and its pure view logic (views,
      // doors, queue order, the focus view's decision and keyboard map, the
      // field panel's labels, formatting and correction payloads).
      'inkorg',
      'mail-search',
      'receipt-hunt',
      // Document reading, classification and extraction: one cycle with arkiv.
      'documents/classify',
      'documents/extract',
      'documents/jobs',
      'documents/read',
      'documents/inbox-extraction',
      // The one reading of an inbox item: assembled from the inbox's readings,
      // its Peppol reader passed in by the caller.
      'documents/reading',
      // Match on arrival: the bank row an arriving underlag looks already paid
      // by, decided with the supplier-invoice and giro rules the caller passes in.
      'documents/bank-match',
    ],
    operationPrefixes: ['inbox-items'],
    v1Segments: ['inbox-items'],
    jurisdictions: SE,
  },
  {
    id: 'collections',
    kind: 'block',
    name: 'Collections',
    nameSv: 'Inkasso',
    summary: 'Reminders, debt collection and invoice delivery through a provider the company activates itself.',
    dependsOn: ['invoicing', 'transactions'],
    layer: 'process',
    // bank-feed: whether a sync has read the account an invoice is paid to
    // (lib/bank-sync/balance-due.ts), asked before a reminder. Code only: a
    // company without a bank connection confirms by hand.
    uses: ['bank-feed', 'vat'],
    // reminders: our own email reminders for companies without a provider
    // (accounted#104), on the same owed and bank guards as the handover.
    libFolders: ['collections', 'reminders'],
    operationPrefixes: ['collections'],
    // An invoice's case lives under the invoice; the longer claim wins over invoicing's 'invoices'.
    v1Segments: ['collections', 'invoices/:id/collection'],
    capability: 'collections',
    jurisdictions: SE,
  },
  {
    id: 'pos',
    kind: 'block',
    name: 'Point of sale',
    nameSv: 'Kassasystem',
    summary: 'Business days from a connected point-of-sale system, booked as daily takings vouchers.',
    dependsOn: [],
    layer: 'process',
    uses: [],
    libFolders: ['pos-sales'],
    operationPrefixes: ['pos-sales'],
    v1Segments: ['pos-sales'],
    jurisdictions: SE,
  },
  {
    id: 'spend',
    kind: 'block',
    name: 'Card spend',
    nameSv: 'Kortköp',
    summary: 'Expenses from a connected company card or spend platform, received with their receipts and coding and booked one verifikat each.',
    dependsOn: [],
    layer: 'process',
    // An utlägg is owed on the liability an employee's expense claim books
    // to (resolveExpenseLiabilityAccount, lib/expenses/payer.ts).
    // vat: representation deducts only the VAT the cap allows
    // (representationVatDeduction, lib/vat/representation-cap.ts).
    uses: ['expenses', 'vat'],
    libFolders: ['spend'],
    operationPrefixes: ['spend'],
    v1Segments: ['spend'],
    jurisdictions: SE,
  },
  {
    id: 'webshop',
    kind: 'block',
    name: 'Webshop orders',
    nameSv: 'Webbshopsordrar',
    summary: 'Orders and refunds from connected webshops, imported as a feed and booked.',
    dependsOn: [],
    layer: 'process',
    // The accounts per destination country read EU membership and the
    // momsdeklaration boxes (lib/webshop-orders/country-routing.ts).
    // transactions: a booking that names its bank row links it to the
    // verifikat through the link door (lib/webshop-orders/order-bank-row.ts).
    // payments: a supplier invoice handed over to a connected payment provider
    // is held to the payment file's own rules (payment-feeds/handoffs.ts).
    uses: ['payments', 'transactions', 'vat'],
    libFolders: ['webshop-orders'],
    operationPrefixes: ['webshop-orders'],
    v1Segments: ['webshop-orders'],
    jurisdictions: SE,
  },
  {
    id: 'skatteverket',
    kind: 'block',
    name: 'Skatteverket',
    nameSv: 'Skatteverket',
    summary:
      'Filing with and reading from Skatteverket over its API: VAT and AGI submission and the skattekonto.',
    dependsOn: [],
    layer: 'integration',
    uses: ['transactions'],
    libFolders: ['skatteverket'],
    operationPrefixes: ['skatteverket', 'skattekonto'],
    v1Segments: ['skatteverket', 'skattekonto'],
    capability: 'skatteverket',
    jurisdictions: SE,
  },
  {
    id: 'deadlines',
    kind: 'block',
    name: 'Deadlines',
    nameSv: 'Viktiga datum',
    summary:
      'The tax and filing deadline calendar generated from the company tax settings, with Swedish holidays and status tracking.',
    dependsOn: [],
    layer: 'foundation',
    uses: [],
    libFolders: ['tax', 'deadlines'],
    // deadlines.list and deadlines.complete (lib/operations/deadlines.ts).
    operationPrefixes: ['deadlines'],
    v1Segments: ['deadlines'],
    jurisdictions: SE,
  },
  {
    id: 'import',
    kind: 'block',
    name: 'Import and migration',
    nameSv: 'Import och flytt',
    summary:
      'Bringing books in: SIE and bank file import, migration from other accounting systems, and onboarding of existing books.',
    dependsOn: [],
    layer: 'composite',
    // payroll: the employee register import (lib/import/employees) checks and
    // seals personnummer and reads tax columns the way the employee commands do.
    // deadlines: a finished import dates the company's helårsmoms from the
    // books that arrived (lib/import/sie-job-worker.ts).
    uses: ['bank-feed', 'deadlines', 'invoicing', 'parties', 'payroll', 'skatteverket', 'transactions', 'vat'],
    libFolders: ['import', 'providers', 'onboarding-books'],
    operationPrefixes: ['imports'],
    v1Segments: ['imports'],
    jurisdictions: SE,
  },
  {
    id: 'parties',
    kind: 'block',
    name: 'Parties',
    nameSv: 'Motparter',
    summary: 'Counterparties observed in the books and the company register lookups that identify them.',
    dependsOn: [],
    layer: 'foundation',
    uses: [],
    // vendor-logos: each counterpart's own icon, fetched once per domain from its website.
    libFolders: ['parties', 'company-lookup', 'vendor-logos'],
    // company-lookup: the public register by organisationsnummer (lib/company-lookup/registry-lookup.ts).
    operationPrefixes: ['company-lookup'],
    v1Segments: ['company-lookup'],
    jurisdictions: SE,
  },
  {
    id: 'corporate',
    kind: 'block',
    name: 'Corporate registers',
    nameSv: 'Bolaget',
    summary:
      'The company as a legal entity: the share register (aktiebok) with its history, the board and other roles over time, the signatory rule and the beneficial owners.',
    dependsOn: [],
    layer: 'foundation',
    uses: ['parties'],
    libFolders: ['bolaget'],
    operationPrefixes: ['share-register', 'share-classes', 'company-roles', 'signatory-rules', 'beneficial-owners', 'corporate-meetings'],
    v1Segments: ['share-register', 'share-classes', 'company-roles', 'signatory-rules', 'beneficial-owners', 'corporate-meetings'],
    jurisdictions: SE,
  },
  {
    id: 'capital',
    kind: 'block',
    name: 'Capital events',
    nameSv: 'Kapital och utdelning',
    summary:
      'The company\'s capital events wired to the books: dividends from the stämma decision to the payout with the split per holder and KU31, shareholder contributions, and issues and reductions of share capital.',
    dependsOn: ['corporate', 'year-end'],
    layer: 'composite',
    // deadlines: the KU31 and KU20 last day is the deadline calendar's
    // kontrolluppgifter date (tax/deadline-config.ts). payroll: the K10
    // löneunderlag asks each payslip whether it was calculated with F-skatt
    // (salary/declared-avgifter.ts).
    uses: ['deadlines', 'parties', 'payroll'],
    // bolaget/owner-tax: what the owners need from the company (the K10
    // underlag, loans with owners, board and VD under ABL 21 kap., KU20).
    libFolders: ['bolaget/capital', 'bolaget/owner-tax'],
    operationPrefixes: ['capital-events', 'ku31', 'dividends', 'shareholder-contributions', 'capital-changes', 'k10', 'k10-inputs', 'owner-loans', 'ku20'],
    v1Segments: ['capital-events', 'ku31', 'dividends', 'shareholder-contributions', 'capital-changes', 'k10', 'owner-loans', 'ku20'],
    jurisdictions: SE,
  },
  {
    id: 'formation',
    kind: 'block',
    name: 'Company formation',
    nameSv: 'Starta aktiebolag',
    summary:
      'Starting an aktiebolag before it exists: the interview checked against the registration rules, the founding documents and the answers for the e-service, and the setup that turns the registered company into one in Accounted with its aktiebok, roles, beneficial owners and share capital booked.',
    dependsOn: ['corporate', 'capital'],
    layer: 'composite',
    uses: ['parties'],
    libFolders: ['formation'],
    operationPrefixes: [],
    v1Segments: [],
    jurisdictions: SE,
  },
  {
    id: 'agent',
    kind: 'block',
    name: 'AI agent',
    nameSv: 'AI-assistent',
    summary: 'The in-product AI assistant: chat, categorization reads, the ledger context it reasons over and its skills.',
    dependsOn: [],
    layer: 'surface',
    // capital: the aktiebok's fåmansföretag reading turns the Fåmansbolag knowledge on (agent-skills/profile-knowledge).
    // spend: the support assistant reads whether the company can connect a card or spend platform (agent/support/spend-offer).
    // vat: the account proposal is told which country the seller is in (vat/seller-country). Code only: a pure read of the document.
    uses: ['bank-feed', 'capital', 'deadlines', 'inbox', 'spend', 'transactions', 'vat'],
    libFolders: ['agent', 'agent-context', 'agent-panel', 'agent-skills', 'ai-handoff', 'context-graph'],
    operationPrefixes: [],
    v1Segments: [],
    capability: 'ai',
    jurisdictions: SE,
  },
  {
    id: 'byra',
    kind: 'block',
    name: 'Accounting firm',
    nameSv: 'Byrå',
    summary: "Tools for accounting firms working across client companies: the client portfolio, cross-company reads, the firm's recurring tasks per client, the hours its team works and what the clients are invoiced for them.",
    dependsOn: [],
    layer: 'surface',
    // supplier-invoices: the client list's Väntar på kund and Redo att betala read its attest queues (crm#1569).
    // invoicing: the client list sorts by the byrå's customer number with the customer register's
    // Kundnr collation (lib/customers/sort.ts). Code only: a pure compare, no invoicing data.
    // parties, skatteverket: the client connect link (lib/clients/connect-link) proves who signs for
    // the client from the register roles (company-lookup/signatory.ts) and reads and mints the ombud
    // appointment through the Skatteverket extension's seam. Code only.
    // transactions: Aktivitet shows a client's waiting proposal with the underlag of the bank row it
    // books, read as the booking review reads it (lib/transactions/transaction-underlag.ts).
    uses: ['bank-feed', 'deadlines', 'invoicing', 'parties', 'skatteverket', 'supplier-invoices', 'transactions'],
    // byra-billing: the firm chooses which clients keep full access and who pays.
    libFolders: ['byra', 'byra-billing', 'clients', 'portfolio'],
    // The firm's recurring tasks for agents (#4166): the writes per client, the week across them.
    // The client connect link for a firm's own portal (lib/clients/connect-link).
    // The time register is the firm's own, so its endpoints stand under byra (lib/byra/time); what the clients
    // pay for the hours stands on the company the firm invoices from.
    operationPrefixes: ['byra-tasks', 'byra-time', 'byra-invoicing', 'byra-agreements', 'client-links'],
    v1Segments: ['portfolio', 'byra', 'byra-tasks', 'byra-invoicing', 'byra-agreements', 'client-links'],
    jurisdictions: [],
  },
]

/**
 * Folders under src/lib that belong to no module: shared infrastructure every
 * module may import, and composition layers (operations, pending operations,
 * the worklist, onboarding) that sit above the modules and wire them
 * together. Their imports are not ratcheted by module pair. `composition`
 * holds the seams a kernel imports to reach blocks (the ledger's reversal
 * hooks); who may import it and what it may import is pinned by
 * compositionSeams in __tests__/boundary.test.ts. Files directly in src/lib
 * (logger.ts, money.ts, init.ts, ...) count as infrastructure too.
 */
export const INFRA_LIB_FOLDERS: readonly string[] = Object.freeze([
  'ai',
  'analytics',
  'api',
  // Who did something, in words ("Claude åt Jonas Ek"): the ledger, the
  // reports, staged operations, Arkiv and the MCP server all name actors.
  'attribution',
  'branding',
  'browser',
  'calendar',
  // Accounted's own community (the Discord invite in the sidebar): app shell,
  // not a bookkeeping module.
  'community',
  // Per-company feature switches: the environment allow-lists and the
  // company_features table, read by switches in every module.
  'company-features',
  'composition',
  'connect',
  // The run ledger of the scheduled jobs and the watch job that reports a
  // killed, failed or missed run: every job passes through it.
  'cron',
  'crypto',
  'currency',
  'dashboard',
  'dates',
  // Kivra and Billo: the mailbox read into the Inkorg and the sending of
  // invoices and payslips to recipients' mailboxes. Transport like email,
  // used by the inbox, invoicing and payroll alike.
  'digital-mailboxes',
  'docs',
  'domains',
  'email',
  'entitlements',
  'env',
  'errors',
  'events',
  'extensions',
  // Company rules for automatic booking (grants): policy over staged
  // operations, a composition layer beside pending-operations and
  // suggestions, for any key credential (not the in-app assistant's module).
  'grants',
  'handles',
  // Hem as an overview: which blocks a person shows, the pages they link and
  // the geometry of its charts. Reads across the blocks like the dashboard.
  'hem',
  'hooks',
  'http',
  // Källor: which ways in the gallery shows (bank, mail, Kivra, shops,
  // Skatteverket, the AI), read across the blocks like the onboarding.
  'kallor',
  // The published legal documents: versions, provider identity and the
  // recipient list, read by the public pages, the middleware and the
  // acceptance flow.
  'legal',
  'lists',
  'modules',
  'navigation',
  'notices',
  'notifications',
  'observability',
  'onboarding',
  'onboarding-journey',
  'operations',
  'pdf',
  'pending-operations',
  // Permissions: the one catalog of what people and their agents may do,
  // the role presets and the door classes every door reads, across modules.
  'permissions',
  // The question list: questions put to the company's people. Filing reads
  // the records of several modules to check what a question rests on.
  'questions',
  'rate-limits',
  'reference-data',
  'sandbox',
  'security',
  'settings',
  'stripe',
  'suggestions',
  'supabase',
  'support',
  'theme',
  // The paid registry (TIC Lens) call budget and shared response cache:
  // a quota counter used by onboarding, the agent composer and the TIC
  // extension alike.
  'tic-budget',
  'ui-state',
  // Priced usage (bank payments, Peppol, Kivra, Billo, signing): counted
  // from each block's own log, stated and billed monthly. Billing
  // infrastructure beside stripe, read by payments and the billing page.
  'usage',
  'vendor-marks',
  // The liquidity forecast: reads across the ledger and the blocks (AR, AP,
  // payment orders, salary, skattekonto, VAT, recurring invoices), like the
  // worklist; its operations belong to the ledger.
  'forecast',
  // The unexplained queue: expected-zero checks that read across the ledger
  // and the blocks (reconciliation, VAT filings, bank rows), like the worklist.
  'unexplained',
  'worklist',
  'xml',
])

function freezeModule(def: ModuleDefinition): ModuleDefinition {
  return Object.freeze({
    ...def,
    dependsOn: Object.freeze([...def.dependsOn]),
    uses: Object.freeze([...def.uses]),
    libFolders: Object.freeze([...def.libFolders]),
    operationPrefixes: Object.freeze([...def.operationPrefixes]),
    v1Segments: Object.freeze([...def.v1Segments]),
    jurisdictions: Object.freeze([...def.jurisdictions]),
  })
}

/** Every module, kernels first. Frozen: read it, never mutate it. */
export const MODULES: readonly ModuleDefinition[] = Object.freeze(DEFINITIONS.map(freezeModule))
