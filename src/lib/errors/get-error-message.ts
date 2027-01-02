/**
 * Maps raw errors to user-friendly localized messages.
 *
 * Priority chain:
 * 1. Zod validation field errors
 * 2. Postgres error code map (a database error envelope never shows the
 *    database's own text: see databaseErrorMessage)
 * 3. HTTP status code map
 * 4. Context-specific fallback
 * 5. Generic fallback
 *
 * Callers can pass an explicit `locale` ('sv' | 'en'). Default 'sv' so existing
 * server-side callers (cron, background jobs, logs) keep their current Swedish
 * output. UI callers should pass the active locale from useLocale() / getLocale().
 *
 * Specific domain phrases (locked period, unbalanced voucher, etc.) remain
 * Swedish for now: those refer to statutory accounting concepts and English
 * users will still see them on Skatteverket-bound surfaces.
 *
 * In the browser the registry's sentences arrive just after the page
 * (loadErrorTexts in ./structured-errors). Until then a registered code
 * answers with the sentence the server sent, or the fallback chain, never
 * with the raw text: see awaitingRegistryText.
 */

import { formatCurrency } from '@/lib/utils'
// Pure module (no next/server): safe for the client bundles this file lives in.
import { formatDimensionValidationIssues } from '@/lib/bookkeeping/dimension-errors'
import {
  describeMissingInvoicePaymentAccount,
  isInvoicePaymentAccountCurrency,
} from '@/lib/cash-accounts/invoice-payment-accounts'
import {
  conflictCode,
  getErrorEntry,
  hasErrorEntry,
  loadErrorTexts,
  siCreateInvalidInputMessages,
} from './structured-errors'
import { EXTEND_FIRST_FISCAL_YEAR_SV } from './missing-fiscal-year'
import { isIsoDateShaped } from '@/lib/invariants/iso-date'
import { bankRowAlreadyBookedMessages } from './match-si-tx-already-booked'
import { FOREIGN_KEY_REFUSAL_CODES, foreignKeyRefusal } from './foreign-key-refusal'
import { databaseRefusal } from './database-refusal'
import { DOCUMENT_PERIOD_LOCK_REFUSAL } from './document-period-lock-refusal'
import { ACCOUNT_NUMBER_MESSAGE } from '@/lib/invariants/account-number'
import { class9KeepRefusalSentence, type Class9KeepRefusal } from '@/lib/import/sie-class9'
import { syncHoldMessage } from '@/lib/bank-sync/sync-hold-message'
import { bankRefusalMessage } from '@/lib/bank-feed/failure-text'
// Pure module (no imports): the wording of an AGI refusal's details.
import { agiIncompleteDataMessages } from '@/lib/salary/agi/missing-company-data'
// Isomorphic registry: a no-op in client bundles.
import { noteErrorCause } from '@/lib/observability/request-errors'

export type ErrorContext =
  | 'invoice'
  | 'supplier_invoice'
  | 'customer'
  | 'article'
  | 'supplier'
  | 'transaction'
  | 'journal_entry'
  | 'settings'
  | 'auth'
  | 'salary'

export type ErrorLocale = 'sv' | 'en'

interface GetErrorMessageOptions {
  context?: ErrorContext
  statusCode?: number
  locale?: ErrorLocale
  /**
   * The caller's own sentence for this failure ("Kunde inte nollställa
   * året"), already in the user's language. Used when nothing in the error
   * is readable, in place of the generic fallback.
   */
  fallback?: string
}

type Bilingual = { sv: string; en: string }

function pick(b: Bilingual, locale: ErrorLocale): string {
  return b[locale] ?? b.sv
}

// A refused delete names the register that still depends on the row, so the
// refusal can say what the row is and what to do instead. The table of
// mapped constraints, and the agent-facing code and remediation for each,
// live in ./foreign-key-refusal (one definition for this mapper,
// getStructuredError and errorResponse). An unmapped refusal still gets the
// generic 23503 sentence below, never the database's own text.
function matchForeignKeyRefusal(code: string, message: string, locale: ErrorLocale): string | null {
  const refusal = foreignKeyRefusal({ code, message })
  if (!refusal || refusal.message_sv === null) return null
  return locale === 'en' ? refusal.message_en : refusal.message_sv
}

// Postgres error codes -> localized messages
const POSTGRES_ERROR_MAP: Record<string, Bilingual> = {
  '23505': { sv: 'En post med samma uppgifter finns redan.', en: 'A record with the same details already exists.' },
  '23503': { sv: 'Posten kan inte ändras eftersom andra uppgifter hör till den.', en: 'This record cannot be changed because other data refers to it.' },
  '23502': { sv: 'Ett obligatoriskt fält saknas.', en: 'A required field is missing.' },
  '42501': { sv: 'Du har inte behörighet att göra det här i företaget. Be en ägare eller administratör om behörighet.', en: 'You do not have permission to do this in the company. Ask an owner or administrator for access.' },
  '42P01': { sv: 'Resursen kunde inte hittas.', en: 'The resource could not be found.' },
  '23514': { sv: 'Värdet är inte tillåtet.', en: 'The value does not meet the allowed constraints.' },
  '40001': { sv: 'En annan ändring pågick samtidigt. Försök igen.', en: 'A concurrent change was in progress. Please try again.' },
  'PT409': { sv: 'En konflikt uppstod. Ladda om sidan och försök igen.', en: 'A conflict occurred. Reload the page and try again.' },
  '40P01': { sv: 'En konflikt uppstod. Försök igen.', en: 'A conflict occurred. Please try again.' },
  '22P02': { sv: 'Värdet är ogiltigt.', en: 'Invalid value supplied.' },
  '22003': { sv: 'Värdet är utanför tillåtet intervall.', en: 'Value is out of allowed range.' },
}

// Why a month-end cannot take an upplupen kostnad or intäkt
// (SI_ACCRUED_COST_PERIOD_LOCKED / INVOICE_ACCRUED_INCOME_PERIOD_LOCKED
// details.blocked[].reason, checkPeriodLock's vocabulary).
const ACCRUED_COST_BLOCK_REASON_SV: Record<string, string> = {
  company_lock_date_covers: 'inom företagets låsdatum',
  period_locked_at_set: 'perioden är låst',
  period_is_closed: 'räkenskapsåret är stängt',
  no_fiscal_period: 'inget räkenskapsår',
  lookup_failed: 'kunde inte kontrolleras',
}

// HTTP status codes -> localized messages
const HTTP_STATUS_MAP: Record<number, Bilingual> = {
  400: { sv: 'Några uppgifter stämmer inte. Kontrollera fälten och försök igen.', en: 'Some of the details are not valid. Check the fields and try again.' },
  401: { sv: 'Din session har gått ut. Logga in igen.', en: 'Your session has expired. Please sign in again.' },
  403: { sv: 'Du har inte behörighet att göra det här i företaget. Be en ägare eller administratör om behörighet.', en: 'You do not have permission to do this in the company. Ask an owner or administrator for access.' },
  404: { sv: 'Det gick inte att hitta. Det kan ha tagits bort: ladda om sidan.', en: 'It could not be found. It may have been removed: reload the page.' },
  409: { sv: 'En konflikt uppstod. Ladda om sidan och försök igen.', en: 'A conflict occurred. Reload the page and try again.' },
  // 413 is answered by the hosting platform, before any route runs, with a
  // plain-text body: the status is the only thing a caller has to go on.
  413: { sv: 'Filen är för stor för att skickas. Försök igen med en mindre fil.', en: 'The file is too large to send. Try again with a smaller file.' },
  415: { sv: 'Filtypen stöds inte.', en: 'That file type is not supported.' },
  422: { sv: 'Uppgifterna kunde inte tas emot. Kontrollera fälten och försök igen.', en: 'The data could not be processed. Check the fields and try again.' },
  429: { sv: 'För många förfrågningar. Vänta en stund och försök igen.', en: 'Too many requests. Wait a moment and try again.' },
  500: { sv: 'Ett oväntat fel uppstod. Försök igen om en stund, och kontakta supporten om det fortsätter.', en: 'An unexpected error occurred. Try again in a moment, and contact support if it keeps happening.' },
  502: { sv: 'Servern är tillfälligt otillgänglig. Försök igen om en stund.', en: 'The server is temporarily unavailable. Please try again shortly.' },
  503: { sv: 'Tjänsten är tillfälligt otillgänglig. Försök igen om en stund.', en: 'The service is temporarily unavailable. Please try again shortly.' },
  // 408 and 504 are answered by the browser or the hosting platform (a
  // function that ran past its time limit), with no body a route wrote: the
  // status is all there is. Without them a timeout read as the generic
  // "Något gick fel", which does not say that waiting and retrying helps.
  408: { sv: 'Det tog för lång tid att skicka uppgifterna. Kontrollera anslutningen och försök igen.', en: 'Sending took too long. Check your connection and try again.' },
  504: { sv: 'Det tog för lång tid att få svar. Försök igen om en stund.', en: 'The answer took too long. Please try again shortly.' },
}

// Context-specific fallbacks
const CONTEXT_FALLBACKS: Record<ErrorContext, Bilingual> = {
  invoice: { sv: 'Kunde inte hantera fakturan. Försök igen.', en: 'Could not process the invoice. Please try again.' },
  supplier_invoice: { sv: 'Kunde inte hantera leverantörsfakturan. Försök igen.', en: 'Could not process the supplier invoice. Please try again.' },
  customer: { sv: 'Kunde inte hantera kunden. Försök igen.', en: 'Could not process the customer. Please try again.' },
  article: { sv: 'Kunde inte hantera artikeln. Försök igen.', en: 'Could not process the article. Please try again.' },
  supplier: { sv: 'Kunde inte hantera leverantören. Försök igen.', en: 'Could not process the supplier. Please try again.' },
  transaction: { sv: 'Kunde inte hantera transaktionen. Försök igen.', en: 'Could not process the transaction. Please try again.' },
  journal_entry: { sv: 'Kunde inte hantera verifikationen. Försök igen.', en: 'Could not process the voucher. Please try again.' },
  settings: { sv: 'Kunde inte spara inställningarna. Försök igen.', en: 'Could not save settings. Please try again.' },
  auth: { sv: 'Ett fel uppstod vid inloggningen. Försök igen.', en: 'An error occurred while signing in. Please try again.' },
  salary: { sv: 'Kunde inte hantera löneuppgifterna. Försök igen.', en: 'Could not process the payroll data. Please try again.' },
}

// Every sentence in the fallback chain names a next step; the last one also
// names the way out when trying again does not help (the dashboard error
// boundary says the same).
const GENERIC_FALLBACK: Bilingual = {
  sv: 'Något gick fel. Försök igen, och kontakta supporten om det fortsätter.',
  en: 'Something went wrong. Try again, and contact support if it keeps happening.',
}

// Known error patterns → user-friendly Swedish messages. A sentence of the
// registry is read when it is needed: nearly every route loads this module, and
// the first look into the registry unpacks it.
const ERROR_PATTERN_MAP: [RegExp, string | null | (() => string)][] = [
  [
    // A document on a verifikat in a locked or closed year: the registry's
    // sentence, read before the generic pattern below, which matches this
    // text too and spoke of creating a verifikat.
    DOCUMENT_PERIOD_LOCK_REFUSAL,
    () => getErrorEntry('DOC_UPLOAD_PERIOD_LOCKED')!.message_sv,
  ],
  [
    /locked\/closed fiscal period/i,
    'Perioden är låst. Verifikationen kan inte skapas i en stängd eller låst period.',
  ],
  [
    /Bokföringen är låst t\.o\.m\./,
    null, // null = extract the Swedish message directly from the raw error text
  ],
  [
    // block_cancel_invoice_with_open_collection_case (migration
    // 20261012030200): an invoice the collections provider is pursuing is
    // never cancelled under it.
    /COLLECTION_CASE_OPEN/,
    'Fakturan har ett öppet inkassoärende. Återkalla ärendet på fakturan innan du makulerar den.',
  ],
  [
    // block_delete_collected_payment and guard_collected_payment_source
    // (migration 20261012030300): a payment the collections provider
    // collected is part of its payout and is rebooked, never removed.
    /COLLECTED_PAYMENT_(DELETE_BLOCKED|SOURCE_LOCKED)/,
    'Betalningen togs emot av inkassobolaget och ingår i dess utbetalning. Den kan inte tas bort här; bokför om den via avräkningen.',
  ],
  [
    // guard_invoice_written_off_status (migration 20261021120700): a claim
    // written off as a konstaterad kundförlust is no longer on 1510.
    /INVOICE_WRITTEN_OFF_STATUS_LOCKED/,
    'Fakturan är bokförd som kundförlust. En betalning efter avskrivningen bokförs som återvunnen kundförlust på fakturan.',
  ],
  [
    // guard_customer_loss_voucher_* (migration 20261021120700): the decision
    // row names the voucher's amounts and date.
    /CUSTOMER_LOSS_VOUCHER_LOCKED/,
    'En kundförlustverifikation rättas inte. Återför verifikationen (storno) och bokför kundförlusten på nytt.',
  ],
  [
    // guard_counterparty_setoff_voucher_* (migration 20261022130100): the
    // set-off row and both invoices name the voucher's amount and date.
    /SETOFF_VOUCHER_LOCKED/,
    'En kvittningsverifikation rättas inte. Återför verifikationen (storno) och bokför kvittningen på nytt.',
  ],
  [
    // counterparty_setoffs_guard (migration 20261022130100): delete_last_voucher
    // or any delete reaching a set-off row.
    /SETOFF_DELETE_BLOCKED|SETOFF_IMMUTABLE/,
    'En kvittning tas aldrig bort eller ändras. Återför kvittningsverifikationen (storno) i stället.',
  ],
  [
    /Entry date .+ is outside fiscal period/i,
    'Datumet ligger utanför det valda räkenskapsåret.',
  ],
  [
    /Only company owners and admins can delete vouchers/i,
    'Endast ägare och administratörer kan radera verifikationer.',
  ],
  [
    /Journal entry not found/i,
    'Verifikationen kunde inte hittas.',
  ],
  [
    // delete_last_voucher has raised "Only posted or draft entries can be
    // deleted (current status: ...)" since 20260528120600; the older wording
    // stays matched for any caller still on it.
    /Only posted (or draft )?entries can be deleted/i,
    'Endast bokförda verifikationer och utkast kan raderas.',
  ],
  [
    /Cannot delete voucher in a closed fiscal period/i,
    'Verifikationen kan inte raderas: räkenskapsåret är stängt.',
  ],
  [
    /Cannot delete voucher in a locked fiscal period/i,
    'Verifikationen kan inte raderas: perioden är låst.',
  ],
  [
    /Cannot delete: other entries reference this voucher/i,
    'Verifikationen kan inte raderas eftersom andra verifikationer (t.ex. storno eller rättelse) refererar till den.',
  ],
  [
    // retain_sie_batch_entry (migration 20260911140532): a verifikation an
    // SIE import posted leaves the ledger only with its whole import, by
    // storno. PH 212: the raw English reached the user, naming no way out.
    /SIE batch entries cannot be deleted/i,
    'Verifikationen kommer från en SIE-import och kan inte raderas en och en. Ångra hela importen under Bokföring > Importera/Exportera > Importhistorik: alla verifikationer i importen makuleras då med storno, och filen kan importeras igen.',
  ],
  [
    // retain_sie_undo_reversal (migration 20261026003000): deleting a storno
    // of an undone SIE import would make the import's verifikationer active
    // again while the import stays undone.
    /undone SIE import cannot be restored/i,
    'Verifikationen makulerar en ångrad SIE-import och kan inte raderas: då blir importens verifikationer aktiva igen. Importera filen på nytt under Bokföring > Importera/Exportera, eller börja om med tomma verifikationsserier med Gör om migrering under Inställningar > Företaget > Företagsuppgifter > Riskzon.',
  ],
  [
    /timed out after \d+m?s/i,
    'Anslutningen mot tjänsten tog för lång tid. Försök igen.',
  ],
  [
    /already has a journal entry/i,
    'Transaktionen är redan bokförd. Ångra kategoriseringen om du vill ändra den.',
  ],
  [
    // GoTrue rejects supabase.auth.signUp with this when the installation
    // runs with disable_signup (closed self-hosted instances). The invitee
    // cannot fix it themselves: point them to whoever runs the installation.
    /signups? not allowed/i,
    'Kontoregistrering är avstängd på den här installationen. Kontakta den som bjöd in dig eller din administratör för att få ett konto.',
  ],
  [
    // GoTrue could not send its own mail (admin invite, confirmation,
    // recovery): almost always missing SMTP configuration on self-hosted.
    /error sending (invite|confirmation|recovery|magic link|email change) email/i,
    'Inloggningstjänsten kunde inte skicka mejlet. Kontrollera installationens SMTP-inställningar och försök igen.',
  ],
]

/** A PT409 refusal the database raised by a registered name speaks for itself. */
function conflictMessage(dbMessage: unknown, locale: ErrorLocale): string {
  const code = conflictCode(dbMessage)
  const entry = code === 'CONFLICT' ? undefined : getErrorEntry(code)
  return entry ? pick({ sv: entry.message_sv, en: entry.message_en }, locale) : pick(POSTGRES_ERROR_MAP.PT409, locale)
}

/**
 * Check if a message matches a known error pattern and return the Swedish translation.
 * Returns null if no pattern matches.
 */
function tryMatchKnownError(message: string): string | null {
  for (const [pattern, translation] of ERROR_PATTERN_MAP) {
    if (pattern.test(message)) {
      if (translation !== null) return typeof translation === 'string' ? translation : translation()
      // Extract the Swedish part from the message
      const match = message.match(/Bokföringen är låst t\.o\.m\. [^.]+\./)
      return match ? match[0] : 'Bokföringen är låst för perioden.'
    }
  }
  return null
}

/**
 * A write to a year an SIE import still holds: the registry's sentence, for
 * the text the database raised and for the engine's error around it. That text
 * is Swedish behind a technical prefix, so it would be shown as it stands.
 */
function importHoldMessage(error: unknown, options: GetErrorMessageOptions): string | null {
  const message = typeof error === 'object' && error !== null ? (error as { message?: unknown }).message : error
  if (typeof message !== 'string' || databaseRefusal(message)?.code !== 'SIE_IMPORT_UNFINISHED') return null
  const entry = getErrorEntry('SIE_IMPORT_UNFINISHED')
  return entry ? pick({ sv: entry.message_sv, en: entry.message_en }, options.locale ?? 'sv') : fallbackMessage(options)
}

/**
 * A Postgres SQLSTATE (two-character class, three-character subclass) or a
 * PostgREST PGRSTnnn code. Every SQLSTATE carries a digit, which keeps an
 * all-letter five-character value (a ROT/RUT work code such as 'BUTIK') from
 * being read as one. Our own codes are words (/^[A-Z_]+$/), never this shape.
 */
function isDatabaseErrorCode(code: unknown): code is string {
  return typeof code === 'string' && (/^(?=.*\d)[0-9A-Z]{5}$/.test(code) || /^PGRST\d{3}$/.test(code))
}

/**
 * Codes whose message the database writes itself: data exceptions (class 22),
 * integrity constraint violations (23), syntax and access rule violations
 * (42), and PostgREST's own PGRST codes. That text is English and names
 * tables, columns, constraints and the rejected values, so it never reaches
 * the user. Codes our RPCs speak through by default (P0001 raise_exception
 * and the rest) are not in this set: their message is ours.
 */
function isDatabaseAuthoredCode(code: string): boolean {
  return code.startsWith('PGRST') || ['22', '23', '42'].includes(code.slice(0, 2))
}

/** The finance lease register's refusals, each written where it is refused with the lease or the account named. */
const FINANCE_LEASE_NAMED_REFUSALS: ReadonlySet<string> = new Set([
  'FINANCE_LEASE_START_NOT_BOOKED',
  'FINANCE_LEASE_STARTED_BEFORE_K3',
  'FINANCE_LEASE_START_YEAR_BOOKED',
  'FINANCE_LEASE_ACCOUNT_VAT',
])

/** A VAT registration's refusals, each written where it is refused with the account, the row or the country named. */
const VAT_REGISTRATION_NAMED_REFUSALS: ReadonlySet<string> = new Set([
  'VAT_REGISTRATION_EXISTS',
  'ACCOUNT_IN_VAT_REGISTRATION',
  'ACCOUNT_HAS_VAT_CODE',
  'SI_VAT_REGISTRATION_NOT_ACTIVE',
  'SI_VAT_REGISTRATION_PURCHASE',
  'SI_VAT_REGISTRATION_RATE',
  'SI_VAT_REGISTRATION_ROW_VAT',
  'SI_VAT_REGISTRATION_ACCOUNT_MISSING',
  'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT',
])

/**
 * The kontantmetoden cut-off's refusals to the button on Bokslut > Kontroll,
 * each written where it is refused with the invoices or the filed VAT
 * periods named (kontantmetod-cutoff-staging.ts).
 */
const KONTANTMETOD_CUTOFF_NAMED_REFUSALS: ReadonlySet<string> = new Set([
  'KONTANTMETOD_CUTOFF_REFUSED',
  'KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED',
  'KONTANTMETOD_CUTOFF_PERIOD_LOCKED',
  'KONTANTMETOD_CUTOFF_ROWLESS_SUPPLIER_INVOICE',
  'KONTANTMETOD_CUTOFF_INVOICE_NOT_CARRIABLE',
  'KONTANTMETOD_LEGACY_COVERED',
  'KONTANTMETOD_CUTOFF_ROT_PARTIAL_MANUAL',
  'KONTANTMETOD_CUTOFF_PAID_BEFORE_POSTING_MANUAL',
])

/**
 * Linking an unbooked invoice to the verifikat that already books it, each
 * refusal written where it is refused with what stands in the way
 * (link-booked.ts, link-booked-invoice.ts). The registry's sentence for the
 * code is Bokför's, or the agent registration's.
 */
const LINK_BOOKED_NAMED_REFUSALS: ReadonlySet<string> = new Set([
  'SI_BOOK_NOT_BOOKABLE',
  'SI_BOOK_CONFLICT',
  'INVOICE_BOOK_NOT_BOOKABLE',
  'INVOICE_REGISTER_VOUCHER_NOT_SALE',
])

/**
 * Whether `code` is registered but its entry is not in this runtime yet: in
 * the browser, a code outside FIRST_LOAD_ERROR_CODES in the moment before
 * the registry's sentences have arrived. The caller then answers with the
 * server's own sentence or the fallback chain, never the raw text, and this
 * starts the load, so the next error has them. Always false on the server.
 */
function awaitingRegistryText(code: unknown): code is string {
  if (typeof code !== 'string' || !hasErrorEntry(code) || getErrorEntry(code)) return false
  void loadErrorTexts()
  return true
}

/** The server's English sentence for a code whose registry entry is on its way, else the fallback chain's. */
function sentEnglish(message_en: unknown, options: GetErrorMessageOptions): string {
  return typeof message_en === 'string' && message_en.trim() ? message_en : fallbackMessage(options)
}

/** The code a message opens with ("CODE" or "CODE: detail"), as our database functions raise some refusals. */
export function openingCode(message: string): string | undefined {
  return /^([A-Z][A-Z0-9_]*)(?::|$)/.exec(message)?.[1]
}

/** A message that opens with a registered code. */
function registeredCodeMessage(message: string, options: GetErrorMessageOptions): string | null {
  const code = openingCode(message)
  if (awaitingRegistryText(code)) return fallbackMessage(options)
  const entry = code ? getErrorEntry(code) : undefined
  return entry ? pick({ sv: entry.message_sv, en: entry.message_en }, options.locale ?? 'sv') : null
}

/**
 * What a database error envelope says to the user (issue #2831).
 *
 * supabase-js hands back `{ code, message, details, hint }`: the same shape as
 * an app error envelope, which is why the bare-envelope branch used to return
 * the database's English text, constraint names included. Here the message
 * is heard only when it was written for the reader: a constraint with its own
 * sentence, a registered code (our RPCs raise e.g. "CASH_ACCOUNT_PRIMARY_
 * INELIGIBLE: disabled" under 23514), a Swedish sentence, or a known pattern.
 * For a database-authored code anything else gets the code's generic Swedish
 * sentence, then the status, context and generic fallbacks.
 *
 * The known patterns apply to every code: delete_last_voucher raises its
 * English refusals as P0001, and the patterns written for them (#369) went
 * unused once the bare-envelope branch returned them first. Beyond these
 * translations, null for the codes our RPCs speak through (P0001 and the
 * rest): the caller keeps its handling, so their messages pass as before.
 */
function databaseErrorMessage(
  code: string,
  message: string,
  options: GetErrorMessageOptions,
): string | null {
  const locale = options.locale ?? 'sv'
  const text = message.trim()
  if (text) {
    const refusal = matchForeignKeyRefusal(code, text, locale)
    if (refusal) return refusal
    const registered = registeredCodeMessage(text, options)
    if (registered) return registered
    if (isSwedishDatabaseMessage(text)) return text
    const known = tryMatchKnownError(text)
    if (known) return known
  }

  if (!isDatabaseAuthoredCode(code)) return null
  const mapped = POSTGRES_ERROR_MAP[code]
  return mapped ? pick(mapped, locale) : fallbackMessage(options)
}

/** Steps 4 to 6 of the priority chain: HTTP status, context, generic. */
function fallbackMessage({ context, statusCode, locale = 'sv', fallback }: GetErrorMessageOptions): string {
  if (statusCode && HTTP_STATUS_MAP[statusCode]) return pick(HTTP_STATUS_MAP[statusCode], locale)
  if (context && CONTEXT_FALLBACKS[context]) return pick(CONTEXT_FALLBACKS[context], locale)
  if (fallback?.trim()) return fallback
  return pick(GENERIC_FALLBACK, locale)
}

/**
 * Swedish tokens that mark a sentence as Swedish. STRONG ones are
 * unambiguous (never English, rare in technical output) and count 2 on their
 * own; WEAK ones are common function words that also exist in English or are
 * too short to be decisive ("till", "den", "det") and count 1 each. Words
 * that are plainly English as well ("under", "men", "om", "en", "vi") are
 * left out on purpose, so an English framework message cannot score on them.
 */
const SWEDISH_STRONG_WORDS = [
  'och', 'att', 'inte', 'är', 'ska', 'finns', 'ingen', 'inget', 'inga', 'redan',
  'bara', 'hos', 'från', 'eller', 'utan', 'också', 'endast', 'ännu', 'igen',
  'kunde', 'gick', 'går', 'måste', 'får', 'saknas', 'lyckades', 'misslyckades',
  'bifogad', 'svarade', 'ange', 'anges',
]
const SWEDISH_WEAK_WORDS = [
  'för', 'med', 'till', 'det', 'den', 'ett', 'av', 'på', 'som', 'har', 'kan',
  'när', 'över', 'mot', 'vid', 'efter', 'innan', 'alla', 'sedan', 'här', 'där',
  'din', 'ditt', 'dina', 'denna', 'detta', 'dessa', 'minst', 'högst',
]
// The strong list is probed with .test(), so it must NOT be global: a global
// regex keeps lastIndex between calls and silently fails the next message.
// The weak list is iterated with matchAll(), which requires the g flag and
// clones the regex per call.
const wordListRe = (words: string[], flags: string) =>
  new RegExp(`(^|[^\\p{L}])(${words.join('|')})(?=$|[^\\p{L}])`, flags)
const SWEDISH_STRONG_RE = wordListRe(SWEDISH_STRONG_WORDS, 'iu')
const SWEDISH_WEAK_RE = wordListRe(SWEDISH_WEAK_WORDS, 'giu')

/**
 * Signs that a string is a technical leak rather than a sentence written for
 * the user: stack frames, file:line references, JS/Node error vocabulary,
 * Postgres/PostgREST/SQL fragments, JSON, URLs. A message carrying any of
 * these is never shown raw, whatever language it is in.
 */
const TECHNICAL_LEAK_PATTERNS: RegExp[] = [
  /\bat \S+ \(/, // stack frame: "at fn (file:1:2)"
  /\.(?:ts|tsx|js|mjs|cjs):\d+/, // file:line
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError)\b/,
  /cannot read propert/i,
  /is not a function\b/i,
  /is not defined\b/i,
  /\bundefined\b/,
  /\bNaN\b/,
  /\bPGRST\d+/,
  /\bSQLSTATE\b/,
  /violates .*constraint/i,
  /duplicate key value/i,
  /relation "/i,
  /column "/i,
  /syntax error at/i,
  /\bE(?:CONN\w+|TIMEDOUT|NOTFOUND|PIPE|HOSTUNREACH)\b/,
  /fetch failed/i,
  /unexpected token/i,
  /\{\s*"/, // JSON object start
  /https?:\/\//,
]

/** Whether a string carries a technical leak (TECHNICAL_LEAK_PATTERNS): never show it raw. */
export function looksLikeTechnicalLeak(message: string): boolean {
  return TECHNICAL_LEAK_PATTERNS.some((pattern) => pattern.test(message))
}

/**
 * Whether a free-text string reads as a Swedish sentence written for the user
 * (issue #2086): it carries å/ä/ö or Swedish words, and shows no sign of
 * being a technical leak (see TECHNICAL_LEAK_PATTERNS). Scoring: å/ä/ö or
 * any STRONG word counts 2, each distinct WEAK word 1, pass at 2. So "Inget
 * skattekonto är registrerat hos Skatteverket." and "Kopplingen misslyckades."
 * pass; "Failed to fetch customer", "Redirect till /login" and
 * "TypeError: x is not a function" do not.
 */
export function looksLikeUserFacingSwedish(message: string): boolean {
  const text = message.trim()
  if (!text) return false
  if (TECHNICAL_LEAK_PATTERNS.some((p) => p.test(text))) return false
  if (/[åäöÅÄÖ]/.test(text)) return true
  return hasSwedishWords(text)
}

/**
 * A failed sync's error as the person may read it: the thrown error through
 * the app's error mapping, kept only when that reads as a Swedish sentence
 * written for a user (the mapping passes a few keywords through, "session"
 * among them, that an English provider error can carry), else `fallback`.
 * Never the raw exception. The nightly feed runners and the manual feed
 * routes answer with it.
 */
export function userFacingFailure(error: unknown, fallback: string): string {
  const mapped = getErrorMessage(error, { fallback })
  return looksLikeUserFacingSwedish(mapped) ? mapped : fallback
}

function hasSwedishWords(text: string): boolean {
  if (SWEDISH_STRONG_RE.test(text)) return true
  const weak = new Set<string>()
  for (const m of text.matchAll(SWEDISH_WEAK_RE)) weak.add(m[2].toLowerCase())
  return weak.size >= 2
}

/**
 * looksLikeUserFacingSwedish for a message the database raised, which is
 * judged on its own words only. The å/ä/ö shortcut does not apply: our RPCs
 * raise English prose around Swedish names ("Only byrå team owners and
 * admins ...", "... is räkenskapsinformation per BFL"), and Postgres quotes
 * the rejected value verbatim (22P02: invalid input syntax for type uuid:
 * "Företag"), so quoted text does not count either.
 */
export function isSwedishDatabaseMessage(text: string): boolean {
  if (TECHNICAL_LEAK_PATTERNS.some((p) => p.test(text))) return false
  return hasSwedishWords(text.replace(/"[^"]*"/g, ''))
}

/**
 * Whether a route's free-text `error` / `message` string is a user-facing
 * Swedish message that should be shown as-is.
 *
 * Two ways in. The keyword list below is the original test; it stays because
 * callers rely on the odd tokens it lets through (e.g. "session"). It was also
 * the ONLY test until issue #2086: a correct sentence without one of the ~30
 * keywords ("Inget skattekonto är registrerat hos Skatteverket.") was dropped
 * and replaced with the generic HTTP-500 text, whose "försök igen senare"
 * advice was wrong for the case. 155 of the 631 message_sv strings in
 * structured-errors.ts failed the keyword test. looksLikeUserFacingSwedish is
 * the second way in, and a registry-wide test pins that every message_sv
 * passes one of the two.
 */
export function isSwedishUserMessage(message: string): boolean {
  const swedishPatterns = [
    /kunde inte/i,
    /kan inte/i,
    /hittades/i,
    /redan/i,
    /låst/i,
    /försök igen/i,
    /ogiltigt?/i,
    /saknas/i,
    /saknar/i,
    /krävs/i,
    /måste/i,
    /redan finns/i,
    /gick fel/i,
    /valideringsfel/i,
    /korrigera/i,
    /bankuppgifter/i,
    /behörighet/i,
    /session/i,
    /förfrågan/i,
    /obligatorisk/i,
    /är låst/i,
    /fält/i,
    /värde/i,
    /felaktig/i,
    /för (lång|kort|stor|liten|många|få)/i,
    /bankgiro/i,
    /personnummer/i,
    /kontonummer/i,
    /clearingnummer/i,
    /nummer är/i,
    /tillgängligt/i,
    /verifikation/i,
    /importera|importen/i,
  ]
  return swedishPatterns.some((p) => p.test(message)) || looksLikeUserFacingSwedish(message)
}

/** The first three of a refusal's reasons, and how many more there are. */
function firstThreeReasons(reasons: string[], locale: ErrorLocale): string {
  const remaining = reasons.length - 3
  return reasons.slice(0, 3).join(' ') + (remaining > 0
    ? ` (+${remaining} ${locale === 'en' ? 'more' : 'till'})` : '')
}

/**
 * The reader's sentence of each issue that carries one in both languages (the
 * Peppol rules an invoice breaks, peppolIssueDetails), or of each warning a
 * person confirms before a booking. Null when none does: any other issue has a
 * field and a message, and is read with its field.
 */
function bilingualIssueReasons(details: unknown, locale: ErrorLocale, list: 'issues' | 'warnings' = 'issues'): string | null {
  const issues = (details as Record<typeof list, unknown> | null | undefined)?.[list]
  if (!Array.isArray(issues)) return null
  const reasons = issues.flatMap((issue: unknown) => {
    const { message_sv: sv, message_en: en } = (issue ?? {}) as { message_sv?: unknown; message_en?: unknown }
    if (typeof sv !== 'string' || typeof en !== 'string') return []
    const sentence = (locale === 'en' ? en : sv).trim()
    return sentence ? [sentence] : []
  })
  return reasons.length > 0 ? firstThreeReasons(reasons, locale) : null
}

/**
 * Extract a user-friendly message from a Zod validation error shape.
 * Returns null if the error is not a Zod error.
 */
function tryParseZodErrors(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null

  const obj = error as Record<string, unknown>

  // Check for Zod-style field errors: { fieldName: ["message"] } or { issues: [...] }
  if (Array.isArray(obj.issues)) {
    const issues = obj.issues as Array<{ message?: string; path?: string[] }>
    const messages = issues
      .slice(0, 3)
      .map((issue) => {
        const field = issue.path?.join('.') || ''
        const msg = issue.message || 'ogiltigt värde'
        return field ? `${field}: ${msg}` : msg
      })
    if (messages.length > 0) return messages.join('. ')
  }

  // Check for { errors: [{ field, message, code }] } shape from validateBody
  if (Array.isArray(obj.errors)) {
    const items = obj.errors as Array<{ field?: string; message?: string }>
    const messages = items
      .slice(0, 3)
      .map((it) => {
        const field = it.field || ''
        const msg = it.message || 'ogiltigt värde'
        return field ? `${field}: ${msg}` : msg
      })
      .filter(Boolean)
    if (messages.length > 0) return messages.join('. ')
  }

  // Check for { errors: { field: ["msg"] } } shape (legacy)
  if (typeof obj.errors === 'object' && obj.errors !== null) {
    const fieldErrors = obj.errors as Record<string, string[]>
    const messages: string[] = []
    for (const [field, msgs] of Object.entries(fieldErrors)) {
      if (Array.isArray(msgs) && msgs.length > 0) {
        messages.push(`${field}: ${msgs[0]}`)
      }
      if (messages.length >= 3) break
    }
    if (messages.length > 0) return messages.join('. ')
  }

  return null
}

/**
 * Get a user-friendly Swedish error message from a raw error.
 *
 * @param error - The raw error. Can be an API response body (object), Error instance, string, or unknown.
 * @param options - Optional context and HTTP status code.
 */
export function getErrorMessage(
  error: unknown,
  options: GetErrorMessageOptions = {}
): string {
  // Inside a route the wrapper keeps the last error made into a message: a
  // handler that answers 500 with it and logs nothing still leaves its cause
  // (lib/observability/request-errors.ts). Elsewhere this does nothing; a
  // client bundle drops the call (typeof window is a build-time constant).
  if (typeof window === 'undefined') noteErrorCause(error, getErrorMessage)
  return mapErrorMessage(error, options)
}

function mapErrorMessage(error: unknown, options: GetErrorMessageOptions): string {
  const { locale = 'sv' } = options

  const importHold = importHoldMessage(error, options)
  if (importHold) return importHold

  // 1. If it's a string, check if it's already Swedish or matches a known pattern
  if (typeof error === 'string' && error.trim()) {
    if (isSwedishUserMessage(error)) return error
    const knownError = tryMatchKnownError(error)
    if (knownError) return knownError
  }

  // 2. If it's an object, try various parsing strategies
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>

    // Before the bare-envelope branch below: a raw PostgREST error has the
    // same { code, message } shape and would be returned verbatim from there.
    // Keyed on `message` being present too, the shape supabase-js returns:
    // a route body like { error: 'Swedish sentence', code } is not one.
    if (obj.code === 'PT409') return conflictMessage(obj.message, locale)
    if (isDatabaseErrorCode(obj.code) && typeof obj.message === 'string') {
      const databaseMessage = databaseErrorMessage(obj.code, obj.message, options)
      if (databaseMessage !== null) return databaseMessage
    }

    // Bare envelope inner-error shape: { code, message, message_en?, ... }.
    // Happens when a caller forwards `result.error` (the inner object) instead
    // of the whole `result`. Pick the English variant when the UI locale is
    // English; otherwise fall back to the Swedish `message`.
    if (typeof obj.code === 'string' && typeof obj.message === 'string' && obj.message.trim()) {
      // Typed domain exceptions (lib/bookkeeping/errors.ts classes) also match
      // this shape, but their `message` is raw English (often a DB constraint
      // string) and must never reach the user verbatim. Normalize the instance
      // into the structured envelope so the per-code branches below own the
      // translation. Class fields are enumerable own props, so { ...obj }
      // carries exactly the details those branches expect (totalDebit,
      // lockDate, reason, issues, ...), while the non-enumerable Error.message
      // stays out of details. Plain objects (forwarded inner envelopes,
      // PostgrestError-shaped literals) keep the passthrough behavior.
      if (error instanceof Error) {
        // Only recurse when the registry knows the code: the structured
        // branches then own the translation. An unknown code (a Node system
        // error like ECONNREFUSED, a Postgres SQLSTATE on a wrapped Error, a
        // stray third-party code) would fall out of the structured path with
        // its raw English message, so instead fall through to the plain
        // handling below: Postgres map, known patterns, Swedish check, and
        // finally the status/context/generic fallbacks.
        if (hasErrorEntry(obj.code)) {
          return mapErrorMessage(
            {
              error: {
                code: obj.code,
                message: obj.message,
                message_en: (obj as { messageEn?: unknown }).messageEn,
                account_numbers: (obj as { accountNumbers?: unknown }).accountNumbers,
                details: { ...obj },
              },
            },
            options
          )
        }
      } else {
        const reasons = obj.code === 'VALIDATION_ERROR' ? bilingualIssueReasons(obj.details, locale) : null
        if (reasons) return reasons
        if (locale === 'en' && typeof obj.message_en === 'string' && obj.message_en.trim()) {
          return obj.message_en
        }
        return obj.message
      }
    }

    // Structured application error: { error: { code, message, message_en?, ... } }
    if (typeof obj.error === 'object' && obj.error !== null) {
      const structured = obj.error as {
        code?: unknown
        message?: unknown
        message_en?: unknown
        account_numbers?: unknown
        details?: unknown
      }
      if (structured.code === 'PT409') return conflictMessage(structured.message, locale)

      // A bank sync that is held back: the registry sentence points agents at
      // the field the time is in (next_allowed_at); a person reads the time.
      const syncHold = syncHoldMessage(structured.code, structured.details, locale)
      if (syncHold) return syncHold

      // A bank's refusal the bank feed has a sentence for (another BankID
      // session still open, a missing right, KYC): the route words only the
      // Swedish, and the registry's English for the code is the line for a
      // refusal without one.
      const bankRefusal = bankRefusalMessage(structured.code, structured.details, locale)
      if (bankRefusal) return bankRefusal

      // A refused delete as errorResponse sends it: the envelope already
      // carries the register's own sentence in both languages (#2831).
      if (typeof structured.code === 'string' && FOREIGN_KEY_REFUSAL_CODES.has(structured.code)) {
        const own = locale === 'en' ? structured.message_en : structured.message
        if (typeof own === 'string' && own.trim()) return own
      }

      // A database error forwarded inside the envelope is judged the same way.
      if (isDatabaseErrorCode(structured.code) && typeof structured.message === 'string') {
        const databaseMessage = databaseErrorMessage(structured.code, structured.message, options)
        if (databaseMessage !== null) return databaseMessage
      }

      // The canonical envelope keeps Zod issues under error.details. Read
      // them before the generic VALIDATION_ERROR registry message in either locale.
      if (structured.code === 'VALIDATION_ERROR') {
        const reasons = bilingualIssueReasons(structured.details, locale)
        if (reasons) return reasons
        const details = structured.details as { issues?: unknown } | undefined
        if (Array.isArray(details?.issues)) {
          const messages = details.issues.flatMap((issue: unknown) => {
            if (!issue || typeof issue !== 'object') return []
            const item = issue as { field?: unknown; message?: unknown; sourceAccount?: unknown }
            if (typeof item.message !== 'string' || !item.message.trim()) return []
            const field = typeof item.field === 'string' ? item.field.slice(0, 120) : ''
            const source = typeof item.sourceAccount === 'string' && /^\d{1,40}$/.test(item.sourceAccount)
              ? item.sourceAccount : null
            if (item.message === ACCOUNT_NUMBER_MESSAGE) {
              const label = source ? (locale === 'en' ? `Source account ${source}` : `Källkonto ${source}`) : field
              const message = /^accounts\.\d+\.number$/.test(field)
                ? locale === 'en'
                  ? 'The account could not be created. Select a target account with exactly four digits in the account mapping step.'
                  : 'Kontot kunde inte skapas. Välj ett målkonto med exakt fyra siffror i kontokopplingen.'
                : field.endsWith('targetAccount')
                ? locale === 'en'
                  ? 'The target account must have exactly four digits. Select an account in the account mapping step.'
                  : 'Målkontot måste ha exakt fyra siffror. Välj ett konto i kontokopplingen.'
                : locale === 'en' ? 'The account number must contain four digits.' : ACCOUNT_NUMBER_MESSAGE
              return [label ? `${label}: ${message}` : message]
            }
            if (TECHNICAL_LEAK_PATTERNS.some(pattern => pattern.test(item.message as string))) return []
            const message = item.message.slice(0, 500)
            return [field ? `${field}: ${message}` : message]
          })
          if (messages.length) return firstThreeReasons(messages, locale)
        }
      }

      // Say what is missing for THIS invoice's currency: on a SEK invoice the
      // registry's currency-neutral text read as a foreign-currency account
      // when the gap was the company's bankgiro (#2126). Before the English
      // registry shortcut on purpose: both locales get the specific text.
      if (structured.code === 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING') {
        // Own local name on purpose: the sek-labelled-amount guard keys
        // currency reads by owner path, and `details` is also the owner of
        // the SEK-only journal totals formatted further down.
        const paymentDetails = structured.details as { currency?: unknown } | undefined
        if (isInvoicePaymentAccountCurrency(paymentDetails?.currency)) {
          return pick(describeMissingInvoicePaymentAccount(paymentDetails.currency), locale)
        }
      }

      // Say which rule refused the supplier invoice: the registry's one
      // sentence for every reason left a customer unable to tell what to
      // change (crm#1377, #96). Both locales, before the English shortcut.
      if (structured.code === 'SI_CREATE_INVALID_INPUT') {
        const reason = siCreateInvalidInputMessages(structured.details)
        if (reason) return locale === 'en' ? reason.message_en : reason.message_sv
      }

      // Name only what the AGI lacks (details.missing_fields, or the
      // generator's own sentence): the registry's one sentence listed every
      // field an AGI could lack. Both locales, before the English shortcut.
      if (structured.code === 'AGI_INCOMPLETE_DATA') {
        const agi = agiIncompleteDataMessages(structured.details)
        if (agi) return locale === 'en' ? agi.message_en : agi.message_sv
      }

      // Where no dialog shows the warnings of a voucher to confirm (one row of
      // a selection of bank rows), they are the reason: what they say, never
      // only that there are some.
      if (structured.code === 'VOUCHER_NEEDS_CONFIRMATION') {
        const warnings = bilingualIssueReasons(structured.details, locale, 'warnings')
        if (warnings) return warnings
      }

      // A match on a booked bank row: name the verifikat that books it, in
      // the UI's locale (accounted#58).
      const booked = typeof structured.code === 'string' ? bankRowAlreadyBookedMessages(structured.code, structured.details) : null
      if (booked) return locale === 'en' ? booked.message_en : booked.message_sv

      // A verifikat that stands unlinked, one that was posted before something
      // after it failed, or the payment already on the invoice: the sentence
      // is about that verifikat, so it names which, unless the route already
      // did.
      if (
        structured.code === 'VOUCHER_POSTED_NOT_LINKED' ||
        structured.code === 'VOUCHER_POSTED_THEN_FAILED' ||
        structured.code === 'MILEAGE_STAMP_FAILED' ||
        structured.code === 'PAYMENT_ALREADY_RECORDED'
      ) {
        // postedVoucher: the engine's error itself, spread into details above.
        const named = structured.details as { voucher?: unknown; postedVoucher?: unknown } | undefined
        const voucher = named?.voucher ?? named?.postedVoucher
        // The engine's error has its own English as the message: the sentence
        // is the registry's, or the server's until the registry is here.
        const entry = structured.code === 'VOUCHER_POSTED_THEN_FAILED' ? getErrorEntry(structured.code) : undefined
        const sentence =
          locale === 'en' ? (entry?.message_en ?? structured.message_en) : (entry?.message_sv ?? structured.message)
        if (typeof voucher === 'string' && typeof sentence === 'string' && !sentence.includes(voucher)) {
          // A rättelse can leave two: its storno and the corrected one.
          const several = voucher.includes(', ')
          return locale === 'en'
            ? `${sentence} The voucher${several ? 's are' : ' is'} ${voucher}.`
            : `${sentence} Verifikation${several ? 'erna' : 'en'} är ${voucher}.`
        }
      }

      // A refused re-date names each blocker (a verifikat, a lock date, a
      // filed declaration) in Swedish domain copy, and the blockers are what
      // the user can act on: an English UI gets the English lead with them,
      // not the lead alone (accounted#18).
      if (
        locale === 'en' &&
        (structured.code === 'FISCAL_PERIOD_DATES_BLOCKED' || structured.code === 'FISCAL_PERIOD_DELETE_BLOCKED')
      ) {
        const blockers = (structured.details as { blockers?: unknown } | undefined)?.blockers
        const named = Array.isArray(blockers)
          ? blockers.flatMap((b: unknown) => {
              const sv = (b as { message_sv?: unknown } | null)?.message_sv
              return typeof sv === 'string' && sv.trim() ? [sv.trim()] : []
            })
          : []
        const sentLead = typeof structured.message_en === 'string' ? structured.message_en : ''
        const lead = awaitingRegistryText(structured.code) ? sentLead : (getErrorEntry(structured.code)?.message_en ?? '')
        return [lead, ...named].join(' ').trim() || fallbackMessage(options)
      }

      // Vacation days the calculation cannot price (issue #85), and a
      // payment file whose paying account lacks its IBAN or BIC (crm#1483):
      // both sentences are composed where the request is refused and name
      // who or which account and what to do, so an English UI gets the
      // English one, not the registry's generic line. A role refusal is the
      // same: it says why this person may not (readOnlyRefusal), and without
      // its own sentence it carries the registry's. So is a mailbox send
      // refused while sending is off, waits for the provider or was declined,
      // an underlag file the import kept off a verifikat because its bytes
      // are already underlag on another (it names both), an invoice
      // issued on a date no fiscal year covers (it names the date), a
      // finance lease the register refuses (it names the lease or the
      // account), and a giro payment Nordea takes from another account (it
      // names that account), a VAT registration that refuses an account or a
      // second registration in the country (it names which), payments too far
      // ahead to sign (it names the last day the bank takes), the
      // kontantmetoden cut-off the year-end
      // check prepares (it names the invoices or the filed VAT periods), and
      // an attest policy whose project has no förattestant left (it names the
      // project), a supplier match that stopped after its storno (it names
      // the reversed verifikat), a company verification the payment provider
      // refused (no payment was involved, as the registry's says), one bank
      // account switched on or off on a connection that changed (it has no
      // account picker to open again, as the registry's says), and a salary to
      // an account the bank would not pay (it names the employees and what to
      // correct), and an invoice that cannot be linked to a verifikat (it
      // says what stands in the way), and an invoice a failed registration
      // left behind (it says what can be done with that one, where the
      // registry's says to book it), and depreciation that stopped halfway
      // (it names the verifikat posted by then), and a currency revaluation
      // asked for too early (it names the first day it can be run). A conflict says which one it is; the
      // registry's English for it is the one word.
      if (
        locale === 'en' &&
        (FINANCE_LEASE_NAMED_REFUSALS.has(structured.code as string) ||
          KONTANTMETOD_CUTOFF_NAMED_REFUSALS.has(structured.code as string) ||
          VAT_REGISTRATION_NAMED_REFUSALS.has(structured.code as string) ||
          LINK_BOOKED_NAMED_REFUSALS.has(structured.code as string) ||
          structured.code === 'SALARY_RUN_VACATION_PAY_UNDETERMINED' ||
          structured.code === 'SALARY_RUN_PAYMENT_FILE_MISSING_BANK_DETAILS' ||
          structured.code === 'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_INVALID' ||
          structured.code === 'DIGITAL_MAILBOX_SENDING_NOT_ACTIVE' ||
          structured.code === 'UNDERLAG_ALREADY_ELSEWHERE' ||
          structured.code === 'INVOICE_BOOK_NO_FISCAL_PERIOD' ||
          structured.code === 'PEPPOL_FISCAL_PERIOD_MISSING' ||
          structured.code === 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED' ||
          structured.code === 'PAYMENT_DATE_TOO_FAR_AHEAD' ||
          structured.code === 'PAYMENT_PROVIDER_REFUSED' ||
          structured.code === 'PAYMENT_RELEASE_NEEDS_BANK_CHECK' ||
          structured.code === 'ATTEST_PROJECT_NO_PRE_ATTESTER' ||
          structured.code === 'BANK_CONFIGURATION_CHANGED' ||
          structured.code === 'MATCH_SI_PAYMENT_FAILED_AFTER_STORNO' ||
          structured.code === 'MATCH_SI_ROW_TAKEN_AFTER_STORNO' ||
          structured.code === 'SI_CREATE_KEPT_UNBOOKED' ||
          structured.code === 'VOUCHER_POSTED_THEN_FAILED' ||
          structured.code === 'FX_REVALUATION_DAY_NOT_OVER' ||
          structured.code === 'CONFLICT' ||
          structured.code === 'FORBIDDEN') &&
        typeof structured.message_en === 'string' &&
        structured.message_en.trim()
      ) {
        return structured.message_en
      }

      // For English UI, return the registry's English message for any known
      // code instead of falling through to the Swedish branches below (which
      // ignored locale: English users were shown Swedish prose). The Swedish
      // path is left entirely unchanged; codes absent from the registry still
      // fall through. The dynamic branches (amounts / lock date / reason) keep
      // owning Swedish display.
      if (locale === 'en' && typeof structured.code === 'string') {
        if (awaitingRegistryText(structured.code)) return sentEnglish(structured.message_en, options)
        const entry = getErrorEntry(structured.code)
        if (entry?.message_en) return entry.message_en
      }

      if (structured.code === 'ACCOUNTS_NOT_IN_CHART' && Array.isArray(structured.account_numbers)) {
        const numbers = structured.account_numbers as string[]
        return `Följande konton behöver aktiveras: ${numbers.join(', ')}`
      }

      // Name the accounts: the registry sentence alone sent a customer back
      // to a mapping step that does not exist in the onboarding flow (desk
      // crm#63). Every import entry now routes class 9 amounts to 2999 itself
      // (#3312), so this fires only for a target someone chose in a mapping:
      // point back at that choice, never at a page outside the user's flow.
      // The English registry text is returned above unchanged. Class 9 chosen
      // where it cannot be kept says why (sie-class9.ts).
      if (structured.code === 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS') {
        const { account_numbers: accounts, class_9: class9 } =
          (structured.details ?? {}) as { account_numbers?: unknown; class_9?: Class9KeepRefusal }
        if (Array.isArray(accounts) && accounts.length > 0) {
          if (class9) return class9KeepRefusalSentence(accounts as string[], class9)
          const list = (accounts as string[]).join(', ')
          const subject = accounts.length === 1 ? `Målkonto ${list} ligger` : `Målkontona ${list} ligger`
          return `${subject} utanför 1000-8999 och kan inte ta emot belopp i balans- och resultatrapporterna. Välj ett konto i 1000-8999 i kontokopplingen och försök igen (observationskonton i klass 9 hör hemma på 2999 OBS-konto).`
        }
      }

      // Name both numbers, so the reader can tell a wrong file from a
      // company registered under the wrong number.
      if (structured.code === 'SIE_IMPORT_ORG_NUMBER_MISMATCH') {
        const details = structured.details as { file_org_number?: unknown; company_org_number?: unknown } | undefined
        if (typeof details?.file_org_number === 'string' && typeof details.company_org_number === 'string') {
          return `SIE-filen gäller organisationsnummer ${details.file_org_number}, men företaget har ${details.company_org_number}. Kontrollera att det är rätt fil och rätt företag, och bekräfta för att importera ändå.`
        }
      }

      if (structured.code === 'JOURNAL_ENTRY_NOT_BALANCED') {
        const details = structured.details as { totalDebit?: number; totalCredit?: number } | undefined
        if (details && typeof details.totalDebit === 'number' && typeof details.totalCredit === 'number') {
          return `Verifikationen balanserar inte (${formatCurrency(details.totalDebit)} debet vs ${formatCurrency(details.totalCredit)} kredit).`
        }
        return 'Verifikationen balanserar inte. Kontrollera att debet och kredit är lika stora.'
      }

      if (structured.code === 'JOURNAL_LINE_NEGATIVE_AMOUNT') {
        return 'En verifikationsrad har ett negativt belopp. Bokför beloppet på motsatt sida i stället.'
      }

      if (structured.code === 'JOURNAL_LINE_BOTH_SIDES_NONZERO') {
        return 'En verifikationsrad kan inte ha belopp i både debet och kredit.'
      }

      if (structured.code === 'FISCAL_PERIOD_NOT_FOUND') {
        return 'Räkenskapsåret hittades inte.'
      }

      if (structured.code === 'ENTRY_DATE_OUTSIDE_FISCAL_PERIOD') {
        return 'Datumet ligger utanför det valda räkenskapsåret.'
      }

      if (structured.code === 'JOURNAL_ENTRY_NOT_FOUND') {
        return 'Verifikationen kunde inte hittas.'
      }

      if (structured.code === 'CANNOT_REVERSE_NON_POSTED') {
        return 'Bara bokförda verifikationer kan återföras (storno).'
      }

      if (structured.code === 'CANNOT_CORRECT_NON_POSTED') {
        return 'Endast bokförda verifikationer kan rättas.'
      }

      if (structured.code === 'ENTRY_ALREADY_REVERSED') {
        return 'Verifikationen är redan återförd (storno). Ladda om sidan och försök igen.'
      }

      if (structured.code === 'CURRENCY_REVALUATION_ALREADY_EXISTS') {
        return 'En valutaomvärdering finns redan för den här perioden.'
      }

      if (structured.code === 'FX_CLOSING_RATE_UNAVAILABLE') {
        // Name the currency and the date: the user needs to know exactly which
        // rate is missing to judge whether to wait or pick another closing
        // date. Nothing was posted, so this is never a partial-state message.
        const details = structured.details as { missingRates?: unknown } | undefined
        const missing = Array.isArray(details?.missingRates)
          ? (details.missingRates as { currency?: unknown; date?: unknown }[])
              .filter((m) => typeof m?.currency === 'string' && typeof m?.date === 'string')
              .map((m) => `${m.currency as string} per ${m.date as string}`)
          : []
        const what = missing.length > 0 ? missing.join(', ') : 'balansdagen'
        return `Ingen valutakurs från Riksbanken finns för ${what}. Valutaomvärderingen har inte bokförts: en uppskattad kurs får inte bokföras mot 3960/7960. Försök igen när kursen är publicerad.`
      }

      if (structured.code === 'INVALID_MAPPING_RESULT') {
        return 'Kontering saknas för transaktionen. Kontrollera bokföringsreglerna.'
      }

      if (structured.code === 'DIMENSION_VALIDATION_FAILED') {
        // Prefer reconstructing the per-code Swedish sentences from the
        // machine-readable issue list (present on both the dashboard and the
        // v1/registry error envelopes); fall back to the message, which the
        // engine already emits in Swedish naming the offending codes.
        const details = structured.details as { issues?: unknown } | undefined
        const formatted = formatDimensionValidationIssues(details?.issues)
        if (formatted) return formatted
        if (typeof structured.message === 'string' && structured.message.trim()) {
          return structured.message
        }
        return 'Ett angivet dimensionsvärde finns inte i dimensionsregistret eller är arkiverat. Skapa värdet i registret först.'
      }

      if (structured.code === 'NO_OPEN_PERIOD_FOR_DATE') {
        return `Det finns ingen räkenskapsperiod som täcker det valda datumet. Skapa eller öppna räkenskapsåret först, under Inställningar → Bokföring och skatt → Räkenskapsår. ${EXTEND_FIRST_FISCAL_YEAR_SV}`
      }

      // TARGET_PERIOD_CLOSED has no branch here: the registry's sentence (both
      // locales) is the one answer. A copy here said the year "kan inte
      // återöppnas", which sent a customer with an unsigned årsredovisning
      // into a dead end (crm#1290).

      if (structured.code === 'TARGET_PERIOD_LOCKED') {
        // A year locked on its own carries the moment it was locked, no "t.o.m." date.
        const lockDate = (structured.details as { lockDate?: string } | undefined)?.lockDate
        return isIsoDateShaped(lockDate)
          ? `Räkenskapsperioden för det valda datumet är låst (t.o.m. ${lockDate}). Lås upp perioden och försök igen.`
          : 'Räkenskapsperioden för det valda datumet är låst. Lås upp perioden och försök igen.'
      }

      // Name each month-end an upplupen kostnad or intäkt cannot book on, and
      // why: the user has to unlock exactly those periods (or create the year).
      if (structured.code === 'SI_ACCRUED_COST_PERIOD_LOCKED' || structured.code === 'INVOICE_ACCRUED_INCOME_PERIOD_LOCKED') {
        const income = structured.code === 'INVOICE_ACCRUED_INCOME_PERIOD_LOCKED'
        const blocked = (structured.details as { blocked?: unknown } | undefined)?.blocked
        const named = Array.isArray(blocked)
          ? blocked.flatMap((entry: unknown) => {
              const { date, reason } = (entry ?? {}) as { date?: unknown; reason?: unknown }
              if (typeof date !== 'string') return []
              const why = typeof reason === 'string' ? ACCRUED_COST_BLOCK_REASON_SV[reason] : undefined
              return [why ? `${date} (${why})` : date]
            })
          : []
        if (named.length > 0) {
          return income
            ? `En upplupen intäkt bokförs sista dagen i varje månad, men ${named.join(', ')} kan inte ta emot verifikationer. Intäkten flyttas inte till en annan månad, så inget har bokförts. Lås upp perioden eller lägg upp räkenskapsåret, eller bokför raden utan periodisering.`
            : `En upplupen kostnad bokförs sista dagen i varje månad, men ${named.join(', ')} kan inte ta emot verifikationer. Kostnaden flyttas inte till en annan månad, så inget har bokförts. Lås upp perioden eller lägg upp räkenskapsåret, eller bokför raden utan periodisering.`
        }
      }

      if (structured.code === 'OB_COMPANY_LOCK_DATE') {
        const details = structured.details as { lockDate?: string } | undefined
        return details?.lockDate
          ? `Bokföringen är låst t.o.m. ${details.lockDate} och ingående balanser kan inte rättas. Ta bort eller flytta låsdatumet under Inställningar → Bokföring och försök igen.`
          : 'Bokföringen är låst av företagets låsdatum och ingående balanser kan inte rättas. Ta bort eller flytta låsdatumet under Inställningar → Bokföring och försök igen.'
      }

      if (structured.code === 'MEANINGLESS_CORRECTION') {
        const details = structured.details as { reason?: string } | undefined
        if (details?.reason === 'no_date_change') {
          return 'Det nya datumet är samma som det nuvarande: det finns inget att flytta.'
        }
        if (details?.reason === 'identical_to_original') {
          return 'Rättelsen är identisk med originalverifikationen: inget har ändrats.'
        }
        if (details?.reason === 'currency_incomplete') {
          return 'Rättelsen ändrar bara valuta, men en rads valuta är ofullständig. En rad vars original är i utländsk valuta bokförs i kronor om valutan saknas, och en rad i utländsk valuta behöver belopp i valuta och kurs. Ange valuta, belopp i valuta och kurs på raden, eller SEK om den ska bokföras i kronor.'
        }
        if (details?.reason === 'negates_original') {
          return 'Rättelsen är originalet med debet och kredit omkastade. Stornon nollställer redan originalet, så rättelsen skulle kasta om beloppen en gång till. Vill du bara ta bort verifikationen: använd Återför (storno). En rättelse innehåller de rader som borde ha bokförts, och omkastade sidor är bara rätt om originalet hade debet och kredit omkastade.'
        }
        return 'Rättelsen ändrar ingenting: varje konto går jämnt ut. En rättelse måste beskriva en faktisk affärshändelse (BFL 5 kap. 5 §).'
      }

      if (structured.code === 'CORRECTION_CHAIN_TOO_DEEP') {
        const details = structured.details as
          | { depth?: number; chainRootVoucher?: string | null }
          | undefined
        const depthPart =
          typeof details?.depth === 'number'
            ? `Kedjan är redan ${details.depth} nivåer djup`
            : 'Rättelsekedjan är redan flera nivåer djup'
        const rootPart = details?.chainRootVoucher
          ? ` (ursprungsverifikat ${details.chainRootVoucher})`
          : ''
        return `${depthPart}${rootPart}. Räkna ut vad hela kedjan blir tillsammans och gör en enda rättelse i stället, eller skicka allow_deep_chain=true för att rätta ändå.`
      }

      if (structured.code === 'BOOKKEEPING_DATABASE_ERROR' || structured.code === 'PERIOD_LOCKED') {
        // A DB-layer error may carry a user-relevant cause (e.g. period lock
        // trigger), and a lock refusal the engine names PERIOD_LOCKED carries
        // the trigger's own text, the lock date in it. Try the known-pattern
        // map before falling back to the generic "kunde inte sparas" message,
        // or, for a lock, to the registry's sentence below.
        if (typeof structured.message === 'string') {
          const matched = tryMatchKnownError(structured.message)
          if (matched) return matched
        }
        if (structured.code === 'BOOKKEEPING_DATABASE_ERROR') return 'Verifikationen kunde inte sparas. Försök igen.'
      }

      if (locale === 'en' && typeof structured.message_en === 'string' && structured.message_en.trim()) {
        return structured.message_en
      }
      if (typeof structured.message === 'string' && structured.message.trim()) {
        // Known codes without a dynamic branch above (e.g. CANNOT_REVERSE_STORNO)
        // carry raw English engine messages: prefer the registry's Swedish
        // message so no typed code surfaces English in a Swedish UI.
        // A code flagged thrown_message_sv composes its Swedish text at the
        // throw site (a date, an amount): that text wins over the static entry.
        if (locale === 'sv' && typeof structured.code === 'string' && !isSwedishUserMessage(structured.message)) {
          if (awaitingRegistryText(structured.code)) return fallbackMessage(options)
          const entry = getErrorEntry(structured.code)
          if (entry?.message_sv && !entry.thrown_message_sv) return entry.message_sv
        }
        return structured.message
      }
      // A refusal the browser found itself is a code with no sentence: the
      // registry has one, as the English path above already answers.
      if (typeof structured.code === 'string') {
        if (awaitingRegistryText(structured.code)) return fallbackMessage(options)
        const entry = getErrorEntry(structured.code)
        if (entry?.message_sv) return entry.message_sv
      }
    }

    // Accumulated per-item validation list from routes that collect several
    // problems before responding, e.g. the salary approve route:
    //   { error: 'Valideringsfel …', details: ['Anna Andersson: Bankuppgifter saknas …', …] }
    // Surface the specific reasons: otherwise this shape falls all the way
    // through to the generic HTTP-400 message and the user learns nothing.
    if (
      Array.isArray(obj.details) &&
      obj.details.length > 0 &&
      obj.details.every((d) => typeof d === 'string' && d.trim() !== '')
    ) {
      const items = (obj.details as string[]).map((d) => d.trim())
      const shown = items.slice(0, 5).join(' • ')
      const more = items.length > 5 ? ` (+${items.length - 5} till)` : ''
      const lead = typeof obj.error === 'string' && obj.error.trim() ? `${obj.error.trim()}: ` : ''
      return `${lead}${shown}${more}`
    }

    // The dashboard's validation summary (lib/api/validate.ts): field labels
    // and Swedish reasons, already the sentence for the person. The errors[]
    // beside it keeps Zod's English for machines, and read first it put
    // "bankgiro: Invalid Bankgiro (...)" in front of a Swedish user.
    if (
      locale === 'sv' &&
      obj.type === 'validation_error' &&
      typeof obj.error === 'string' &&
      obj.error.startsWith('Valideringsfel: ')
    ) {
      return obj.error
    }

    // Try Zod validation errors
    const zodMessage = tryParseZodErrors(obj)
    if (zodMessage) return zodMessage

    // Try Postgres error code
    if (typeof obj.code === 'string' && POSTGRES_ERROR_MAP[obj.code]) {
      return pick(POSTGRES_ERROR_MAP[obj.code], locale)
    }

    // Try known error patterns (e.g. locked period triggers)
    for (const field of ['error', 'message'] as const) {
      if (typeof obj[field] === 'string' && obj[field].trim()) {
        const knownError = tryMatchKnownError(obj[field])
        if (knownError) return knownError
      }
    }

    // Try error.message if it's already a good Swedish message
    if (typeof obj.error === 'string' && obj.error.trim()) {
      if (isSwedishUserMessage(obj.error)) return obj.error
    }

    if (typeof obj.message === 'string' && obj.message.trim()) {
      if (isSwedishUserMessage(obj.message)) return obj.message
    }
  }

  // 3. Error instance
  if (error instanceof Error && error.message.trim()) {
    const knownError = tryMatchKnownError(error.message)
    if (knownError) return knownError
    if (isSwedishUserMessage(error.message)) return error.message
  }

  // 4-6. HTTP status code map, context-specific fallback, generic fallback
  return fallbackMessage(options)
}

// PSD2 bank-connection OAuth callback errors. The Enable Banking callback
// route redirects the browser back to /settings/banking with a user-facing
// message. The raw provider code/description used to be passed through
// verbatim ("server_error", "invalid_state"), which left a stuck user with
// nothing to act on and support with nothing to answer (issue #1716: the
// Handelsbanken corporate fullmakt failures). Known codes get a Swedish
// explanation; the raw provider description is appended in parentheses so
// the underlying error still reaches the user (and a screenshot to support).
const BANK_CONNECTION_ERROR_MAP: Record<string, string> = {
  server_error:
    'Banken kunde inte slutföra godkännandet på grund av ett fel på bankens sida. Försök igen om en stund. Gäller det företagskonton kan banken kräva en fullmakt innan kopplingen godkänns.',
  temporarily_unavailable:
    'Bankens anslutningstjänst är tillfälligt otillgänglig. Försök igen om en stund.',
  invalid_request:
    'Banken godtog inte anslutningen. Försök igen, och kontakta supporten om felet kvarstår.',
  // Internal callback tokens (not from the bank) that were previously shown raw.
  invalid_state:
    'Anslutningen hör inte ihop med något pågående försök. Det kan hända om försöket tog för lång tid eller om ett nytt försök startades under tiden. Starta bankkopplingen på nytt.',
  missing_parameters:
    'Banken skickade ett ofullständigt svar tillbaka. Starta bankkopplingen på nytt.',
  invalid_code_format:
    'Banken skickade ett ogiltigt svar tillbaka. Starta bankkopplingen på nytt.',
}

const BANK_CONNECTION_CANCELLED_MESSAGE =
  'Anslutningen avbröts hos banken innan den slutfördes. Ingen bankkoppling skapades. Försök igen och slutför alla steg hos banken.'

// The bank refused the login itself. For a company account this is almost
// always a missing or unlinked open banking permission (fullmakt) for the
// person logging in: Handelsbanken reports an unlinked "API Företag" fullmakt
// as access_denied "Invalid credentials" (seen from 2026-09-14), which used
// to read as "you cancelled" and sent people back to retry the same thing.
const BANK_CONNECTION_INVALID_CREDENTIALS_MESSAGE =
  'Banken godkände inte inloggningen. Gäller det företagskonton behöver personen som loggar in ha bankens fullmakt för öppna API:er (open banking) kopplad till sig innan anslutningen kan godkännas. Kontrollera fullmakten hos banken och försök igen.'

// The login worked but the bank has not opened account information to it:
// SEB answers "You cannot retrieve account information, please ask PSU to
// contact bank". Retrying cannot help; the bank has to enable access.
const BANK_CONNECTION_ACCOUNT_ACCESS_MESSAGE =
  'Banken har inte gett den här inloggningen tillgång till kontoinformation. Be banken aktivera åtkomst via öppna API:er (open banking) för kontot och försök sedan igen.'

const BANK_CONNECTION_SESSION_EXPIRED_MESSAGE =
  'Inloggningen hos banken hann gå ut innan anslutningen slutfördes. Starta bankkopplingen på nytt och slutför alla steg hos banken direkt.'

const BANK_CONNECTION_FALLBACK_MESSAGE =
  'Banken avvisade anslutningen. Försök igen, och kontakta supporten om felet kvarstår.'

// Same shape the callback route keys its expired-vs-error decision on.
const BANK_SESSION_EXPIRY_PATTERN =
  /session.?expired|expired.?session|closed.?session|session.?closed|invalid.?session|session.?not.?found/i

/**
 * What an `access_denied` (or cancel-worded) callback actually meant, read
 * from the provider description. `null` for every other code.
 *
 *  - `cancelled`: the person stopped at the bank (cancel/abort/denied consent,
 *    or a bare access_denied with no description). Expected outcome.
 *  - `invalid_credentials`: the bank refused the login. On a company account
 *    that is the missing or unlinked open banking fullmakt.
 *  - `account_access`: login accepted, account information not opened to it.
 *  - `other`: access_denied with a description we do not recognise.
 *
 * Shared by the message mapper, the callback's log level and the settings
 * page hints so the three cannot drift apart (the previous split is exactly
 * how a real fullmakt failure got labelled "you cancelled" for a week).
 */
export type BankConnectionDenialReason =
  | 'cancelled'
  | 'invalid_credentials'
  | 'account_access'
  | 'other'

const BANK_DENIAL_CANCEL_PATTERN = /cancel|abort|denied|declin/i
const BANK_DENIAL_CREDENTIALS_PATTERN = /invalid.?credential|wrong.?credential|bad.?credential|authentication.?failed|login.?failed|incorrect.?(password|pin|credential)/i
const BANK_DENIAL_ACCOUNT_ACCESS_PATTERN =
  /cannot.?retrieve.?account|account.?information|contact.?(the.?)?bank|ask.?psu|psu.?(has|must|should|needs)|not.?(been.?)?(authori[sz]ed|entitled|permitted)|no.?(access|permission).?to.?account/i

export function classifyBankConnectionDenial(
  errorCode: string,
  errorDescription?: string | null
): BankConnectionDenialReason | null {
  const code = errorCode.trim()
  const description = errorDescription?.trim() || null

  // A cancel can arrive under any code ("server_error: Cancelled by user").
  // Matched on the description alone: the code access_denied itself contains
  // "denied" and must not turn every denial into a cancel.
  if (description && BANK_DENIAL_CANCEL_PATTERN.test(description)) return 'cancelled'
  // Some banks name the cancel in the code itself (error=cancelled, no
  // description). Only cancel/abort count there, for the reason above.
  if (code !== 'access_denied') return /cancel|abort/i.test(code) ? 'cancelled' : null
  if (!description) return 'cancelled'
  if (BANK_DENIAL_CREDENTIALS_PATTERN.test(description)) return 'invalid_credentials'
  if (BANK_DENIAL_ACCOUNT_ACCESS_PATTERN.test(description)) return 'account_access'
  return 'other'
}

/**
 * Map a PSD2 authorization callback outcome (OAuth error code plus optional
 * provider description) to a Swedish user message. Always Swedish: the bank
 * redirect carries no locale, and bank-connection surfaces follow the
 * user-facing-errors-are-Swedish rule.
 */
export function getBankConnectionErrorMessage(
  errorCode: string,
  errorDescription?: string | null
): string {
  const code = errorCode.trim()
  const description = errorDescription?.trim() || null
  const combined = `${code} ${description ?? ''}`

  const denial = classifyBankConnectionDenial(code, description)
  // User cancelled at the bank: an expected outcome, keep it clean without
  // echoing the provider text back.
  if (denial === 'cancelled') {
    return BANK_CONNECTION_CANCELLED_MESSAGE
  }
  // The two denial shapes a retry cannot fix get their own explanation. The
  // bank's own sentence still rides along in parentheses (support reads it
  // off the screenshot).
  if (denial === 'invalid_credentials') {
    return `${BANK_CONNECTION_INVALID_CREDENTIALS_MESSAGE} (${description})`
  }
  if (denial === 'account_access') {
    return `${BANK_CONNECTION_ACCOUNT_ACCESS_MESSAGE} (${description})`
  }

  let base: string
  if (BANK_SESSION_EXPIRY_PATTERN.test(combined)) {
    base = BANK_CONNECTION_SESSION_EXPIRED_MESSAGE
  } else {
    base = BANK_CONNECTION_ERROR_MAP[code] ?? BANK_CONNECTION_FALLBACK_MESSAGE
  }

  // Surface the underlying provider error: without it the user (and support,
  // via a screenshot) cannot tell one failure from another.
  return description && description !== code ? `${base} (${description})` : base
}

const PROVIDER_REASON_PREFIX: Bilingual = {
  sv: 'Leverantörens svar',
  en: 'Provider response',
}

/**
 * The provider refused ONE register while the grant itself keeps working: a
 * Fortnox user without rights to leverantörsregistret, a Bokio token with a
 * narrower scope. A reconnect as the same user re-mints the same grant and
 * hits the same refusal, so the copy names a different user instead.
 *
 * The base copy is the registry's PROVIDER_RESOURCE_FORBIDDEN entry, not a
 * second copy of it: the same sentence has to reach the toast, the API
 * envelope and the public error catalogue (lib/docs/content/errors.ts renders
 * the registry verbatim). The entry's existence is locked by
 * lib/errors/__tests__/structured-errors.test.ts.
 *
 * `reason` is the provider's own sentence (e.g. Fortnox'
 * "Saknar behörighet för leverantörsregister."), appended verbatim because it
 * is the only part that names the register. Omitted when the provider sent an
 * opaque body, which Bokio does.
 */
export function getProviderResourceForbiddenMessage(
  reason?: string | null,
  locale: ErrorLocale = 'sv',
): string {
  const entry = getErrorEntry('PROVIDER_RESOURCE_FORBIDDEN')!
  const base = pick({ sv: entry.message_sv, en: entry.message_en }, locale)
  const detail = reason?.trim()
  return detail ? `${base} ${pick(PROVIDER_REASON_PREFIX, locale)}: "${detail}"` : base
}

/**
 * Helper that parses a Response body and returns a user-friendly error message.
 */
export async function getResponseErrorMessage(
  response: Response,
  context?: ErrorContext,
  locale?: ErrorLocale,
): Promise<string> {
  try {
    const body = await response.json()
    return getErrorMessage(body, { context, statusCode: response.status, locale })
  } catch {
    // The body is not JSON: the message comes from the status code alone.
    return getErrorMessage(null, { context, statusCode: response.status, locale })
  }
}
