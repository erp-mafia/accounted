/**
 * Capability keys: the single namespace behind the SaaS paywall AND the
 * per-tenant modularity / marketplace vision. Each key names one gateable
 * feature; a company "has" it when an unexpired capability_grant exists
 * (entitlement) and it isn't explicitly disabled (enablement).
 *
 * These keys are a STABLE CONTRACT: grant rows, the future marketplace catalog,
 * and per-tenant module toggles all reference them. Add keys; never rename one.
 */
export const CAPABILITY = {
  /** AI assistant chat, onboarding composer, and document field extraction (Anthropic/Bedrock). */
  ai: 'ai',
  /** Bank sync / PSD2 (Enable Banking). Freeze-and-retain: tokens are NOT revoked on downgrade. */
  bank_sync: 'bank_sync',
  /** Skatteverket filing/sync (VAT, AGI, skattekonto) via BankID. */
  skatteverket: 'skatteverket',
  /**
   * Outbound transactional email without a limit: invoices, credit notes,
   * copies, reminders, payment confirmations, payslips (Resend). Every plan
   * emails; without this key a company sends FREE_EMAILS_PER_MONTH a month
   * (lib/usage/free-email.ts), which every send path asks where it asked for
   * this key before. Auth/account email is never gated.
   */
  email_send: 'email_send',
  /** Org-number lookup / enrichment (TIC). NOT gated: identity/lookup is always free. */
  org_lookup: 'org_lookup',
  /** EU VAT-number validation (VIES). NOT gated: identity/lookup is always free. */
  vat_validation: 'vat_validation',
  /** Riksbanken FX auto-fetch. Not gated; manual rate entry is always allowed. */
  currency_rates: 'currency_rates',
  /** Cloud backup to Google Drive. Not gated. */
  cloud_backup: 'cloud_backup',
  /** Migration import from other systems (Fortnox/Visma/Bokio/BL/Briox). Not gated. */
  migration: 'migration',
  /** Bolagsverket iXBRL årsredovisning filing. Reserved (extension not yet enabled). */
  bolagsverket: 'bolagsverket',
  /** Stripe Connect: auto payment links on invoices + payment/payout sync. */
  stripe_payments: 'stripe_payments',
  /** WooCommerce store sync: orders/refunds imported as a transaction feed. */
  woocommerce_sync: 'woocommerce_sync',
  /** Shopify store sync: orders/refunds imported as a transaction feed. */
  shopify_sync: 'shopify_sync',
  /** Nyehandel store sync: orders/refunds imported as a webshop_orders feed. */
  nyehandel_sync: 'nyehandel_sync',
  /** Zettle purchase sync: paid purchases/refunds imported as a webshop_orders feed. */
  zettle_sync: 'zettle_sync',
  /**
   * Multiple people working in one company. Without it only the OWNER can
   * enter the company: every other membership goes dormant (never deleted)
   * after a 20-day post-lapse grace window, and new invites are blocked.
   * See lib/entitlements/multi-user.ts for the derived entitled/grace/frozen
   * state; company_capability_config does NOT apply to this key (it gates
   * member access, not a feature surface).
   */
  multi_user: 'multi_user',
  /**
   * Invoice and signing email from the company's own verified sending domain
   * (Resend domain per company). Opt-in: granted manually per company, NOT part of
   * PAID_CAPABILITIES, so it is never trial-seeded or written by the Stripe
   * subscription sync. Without the grant the settings section is hidden and
   * mail keeps leaving from the platform sender.
   */
  custom_sender_domain: 'custom_sender_domain',
  /**
   * Peppol e-invoicing (send/receive via a Peppol Access Point). Never free:
   * on hosted it needs a paid account plus the operator-granted Peppol access
   * on top of the plan; on a self-host it is brokered through the connector
   * (with a per-key one-address and volume quota).
   */
  peppol: 'peppol',
  /**
   * Reminders, debt collection and invoice delivery through a provider the
   * company activates itself (lib/collections; the provider is described at
   * runtime by the Connect catalogue, never named here). In
   * PAID_CAPABILITIES like every other paid service: the Stripe subscription
   * sync, operator grants and, since 2026-10-22, the trial write it. The
   * grant gates START paths only (activation, handover, delivery, the daily
   * batch): a lapsed plan or trial never stops the duties toward a case
   * already open at the provider (lib/collections/flags.ts).
   */
  collections: 'collections',
  /**
   * BankID signing of archive documents (lib/signing): sending a PDF for
   * signing, from the app, v1 or MCP, and the board's BankID signatures on a
   * locked årsredovisning. Part of the paid plan and the trial, no fee per
   * document. The grant
   * gates START paths only (creating a request): a lapsed plan never stops
   * a signer finishing a request already sent, nor anyone reading the
   * signed copy and evidence package.
   */
  signing: 'signing',
  /**
   * Received mail from a connected mailbox, read through Accounted Connect's
   * `mail` family (extensions/general/mail/lib/mail-reader.ts). Not part of
   * the paid plan: on hosted the per-company switch `mail_reader`
   * (lib/company-features) decides whose mailboxes are read; on a self-host
   * it is one of the CONNECTOR_CAPABILITIES, held while the connector key
   * carries the `mail` scope.
   */
  mail: 'mail',
} as const

export type CapabilityKey = (typeof CAPABILITY)[keyof typeof CAPABILITY]

/**
 * The set withheld on the manual tier since the 2026-07-07 cutover: the
 * recurring external services only.
 *
 * NOT gated:
 *   - identity & lookup: TIC org_lookup, VIES vat_validation, BankID login.
 *   - currency_rates (FX auto-fetch) and cloud_backup.
 * Internal bookkeeping is always fully usable on the manual tier.
 *
 * NOTE: bank_sync and skatteverket are paid capabilities even though their
 * flows use BankID as an auth step.
 */
export const PAID_CAPABILITIES: readonly CapabilityKey[] = [
  CAPABILITY.ai,
  CAPABILITY.bank_sync,
  CAPABILITY.skatteverket,
  CAPABILITY.email_send,
  CAPABILITY.stripe_payments,
  CAPABILITY.woocommerce_sync,
  CAPABILITY.shopify_sync,
  CAPABILITY.nyehandel_sync,
  CAPABILITY.zettle_sync,
  // Trial-seeded and Stripe-synced like the rest. The owner-only dormancy
  // rule in lib/entitlements/multi-user.ts is OFF by default since
  // 2026-09-10 (issue #2494): the key is kept and granted so the gate can
  // be re-armed by env, but nothing withholds extra users today.
  CAPABILITY.multi_user,
  // Trial-seeded since 2026-10-22 (paid plan only before).
  CAPABILITY.collections,
  // Trial-seeded and Stripe-synced since 20261028130000.
  CAPABILITY.signing,
] as const

/**
 * Paid capabilities a trial never includes: only a paying subscription (the
 * Stripe sync) or an operator grant
 * unlocks them. Empty since 2026-10-22: collections was the only one and is
 * now part of the trial (migration 20261022120000); a lapsed trial still
 * finishes the cases it opened.
 */
export const PAID_PLAN_ONLY_CAPABILITIES: readonly CapabilityKey[] = [] as const

/**
 * What the company-creation trial seeds: PAID_CAPABILITIES minus the paid-plan
 * only keys. The VALUES list in seed_trial_capability_grants() (latest body in
 * supabase/migrations/20261216193300_nyehandel_sync_capability.sql) must match this
 * list; tests/pg/trial-suppression-byra.pg.test.ts pins it.
 */
export const TRIAL_CAPABILITIES: readonly CapabilityKey[] = PAID_CAPABILITIES.filter(
  (key) => !PAID_PLAN_ONLY_CAPABILITIES.includes(key),
)

/**
 * What a byrå account is set up with (create_byra_account, latest body in
 * migration 20261216193300): every paid capability plus the own sending domain, as
 * open-ended manual grants on the byrå team, which cover every client
 * company in it. multi_user is in the list but written by the team insert
 * itself (trg_seed_byra_team_multi_user). The ARRAY in create_byra_account()
 * must match this list; tests/pg/create-byra-account.pg.test.ts pins it.
 */
export const BYRA_ACCOUNT_CAPABILITIES: readonly CapabilityKey[] = [
  ...PAID_CAPABILITIES,
  CAPABILITY.custom_sender_domain,
] as const

/**
 * Capabilities that a SELF-HOSTED instance cannot provide on its own because
 * they run on services Accounted operates (the PSD2/AISP bank connection,
 * the Skatteverket API client, the TIC lookup contract, the migration
 * gateway, the collections providers, the mail family). On hosted these
 * follow the normal paywall (bank_sync, skatteverket and collections are in
 * PAID_CAPABILITIES; org_lookup and migration are free; mail is switched on
 * per company instead).
 * On a self-host every other capability is always on, and exactly these fall
 * through to the grant lookup: the hourly connector sync writes
 * `source = 'connector'` grants for them from the instance's connector key
 * (lib/connect/instance, arriving with the connector-keys stack PR #1748).
 * A self-host serving an upstream from its OWN credentials holds that
 * capability outright (see own-credentials.ts): only keyless-and-credential-
 * less connector capabilities are withheld. Deliberately NOT part of
 * PAID_CAPABILITIES and NOT seeded by the trial trigger: hosted companies
 * never receive connector grants.
 */
export const CONNECTOR_CAPABILITIES: readonly CapabilityKey[] = [
  CAPABILITY.bank_sync,
  CAPABILITY.skatteverket,
  CAPABILITY.org_lookup,
  CAPABILITY.migration,
  CAPABILITY.peppol,
  // The provider runs behind Accounted Connect only (no own-credentials form):
  // a self-host needs the `collections` scope on its connector key.
  CAPABILITY.collections,
  // Received mail from a connected mailbox (the `mail` family): Connect reads
  // the provider with a token the installation sends per call.
  CAPABILITY.mail,
] as const

export function isConnectorCapability(key: CapabilityKey): boolean {
  return (CONNECTOR_CAPABILITIES as readonly string[]).includes(key)
}

/**
 * Paid MCP tools → required capability. The MCP/agent path is a paid chokepoint
 * just like the HTTP routes, so the dispatcher gates these the same way it gates
 * API-key scope (see mcp-server `tools/call`). External-service WRITE tools
 * appear here: send_invoice (email) and the two Skatteverket submissions. The
 * email tools are open on every plan: for email_send the dispatcher asks the
 * month's free emails (lib/usage/free-email.ts) instead of the grant. The
 * read/local SKV tools (generate_agi, vat_declaration_validate/status, agi_status)
 * stay free: the §4 carve-out forbids blocking a statutory filing obligation.
 *
 * The document upload tools are not gated: like the HTTP inbox upload they
 * store the underlag on any tier and run the paid AI OCR (Bedrock, via
 * extractInvoiceFields) only when the company has CAPABILITY.ai, checked at
 * the OCR call, so a free-tier key can archive underlag but never trigger
 * paid extraction. bank_sync gates
 * gnubok_connect_bank (the onboarding connect link) and gnubok_sync_bank
 * (the agent-triggered PSD2 sync, a paid Enable Banking call per account).
 */
export const MCP_TOOL_CAPABILITY_MAP: Readonly<Partial<Record<string, CapabilityKey>>> = {
  gnubok_send_invoice: CAPABILITY.email_send,
  gnubok_bulk_send_invoices: CAPABILITY.email_send,
  // Emails every employee a payslip link (operation salary-runs.send-payslips).
  gnubok_send_payslips: CAPABILITY.email_send,
  gnubok_vat_declaration_submit: CAPABILITY.skatteverket,
  gnubok_agi_submit: CAPABILITY.skatteverket,
  // Onboarding connect-link tools (issue #1814): gated like the links' targets.
  gnubok_connect_bank: CAPABILITY.bank_sync,
  // Agent-triggered PSD2 sync: a paid Enable Banking call per account.
  gnubok_sync_bank: CAPABILITY.bank_sync,
  gnubok_connect_skatteverket: CAPABILITY.skatteverket,
  // Sending a document for BankID signing (createSigningRequest re-checks it).
  gnubok_request_signature: CAPABILITY.signing,
  gnubok_request_arsredovisning_signatures: CAPABILITY.signing,
  // The MCP document uploads are not here: they archive the underlag on any
  // tier and skip only the paid OCR without `ai` (createDocumentInboxItem in
  // the MCP server), as the dashboard upload and v1 POST /documents do.
} as const

/**
 * Paid pending-operation types → required capability. Keyed by
 * `pending_operations.operation_type`. This is the commit-time twin of
 * MCP_TOOL_CAPABILITY_MAP: it gates the actual external-service call inside
 * commitPendingOperation, so an operation staged during the trial cannot be
 * committed once the grant has expired, regardless of caller (MCP approve tool
 * or the UI approval path). Keep the values in sync with MCP_TOOL_CAPABILITY_MAP.
 * For email_send the commit asks the month's free emails instead of the grant
 * (lib/usage/free-email.ts); the entry also marks the op as one the sandbox
 * never commits.
 */
export const PAID_OPERATION_CAPABILITY_MAP: Readonly<Partial<Record<string, CapabilityKey>>> = {
  send_invoice: CAPABILITY.email_send,
  bulk_send_invoices: CAPABILITY.email_send,
  send_payslips: CAPABILITY.email_send,
  // The approved reminder batch emails the company's customers, like an invoice send.
  reminder_daily_batch: CAPABILITY.email_send,
  submit_vat_declaration: CAPABILITY.skatteverket,
  submit_agi: CAPABILITY.skatteverket,
  request_signature: CAPABILITY.signing,
  request_arsredovisning_signatures: CAPABILITY.signing,
} as const

/**
 * Extension workspace → required capability, keyed by `sector/slug`. This is the
 * page/nav twin of the API-route gates: an extension whose entire value is a
 * paid service should not just 403 its writes but be hidden from the sidebar and
 * blocked at the page so a non-payer never lands on a dead workspace.
 * Both the sidebar item and the /e/[sector]/[slug] page read this map so the two
 * surfaces can never drift apart.
 *
 * invoice-inbox is not in it: the inbox, its own address and the digital
 * mailboxes (Kivra, Billo) that deliver into it are open on every plan. Reading
 * a document with AI is gated on `ai` where it runs: upload-and-extract.ts
 * stores an unread document without it, and the retry route refuses.
 */
export const EXTENSION_REQUIRED_CAPABILITY: Readonly<Partial<Record<string, CapabilityKey>>> = {} as const

/** Which paid capability (if any) an extension workspace requires to be usable. */
export function requiredCapabilityForExtension(
  sector: string,
  slug: string,
): CapabilityKey | undefined {
  return EXTENSION_REQUIRED_CAPABILITY[`${sector}/${slug}`]
}

/**
 * Extension workspaces the sandbox company sees locked although they need no
 * capability, keyed by `sector/slug`: their point is a connection to the
 * outside (the inbox's own address, Kivra, Billo, Gmail) that an anonymous
 * demo visitor must not open (lib/sandbox/guard.ts).
 */
const SANDBOX_LOCKED_EXTENSIONS: ReadonlySet<string> = new Set(['general/invoice-inbox'])

/** Whether the sandbox company sees this extension's workspace locked: one that needs a capability, or one listed above. */
export function extensionLockedInSandbox(sector: string, slug: string): boolean {
  return requiredCapabilityForExtension(sector, slug) !== undefined || SANDBOX_LOCKED_EXTENSIONS.has(`${sector}/${slug}`)
}
