/**
 * An SIE file mailed to the company's inbox address becomes a proposal: its
 * new verifikat wait in Att godkänna, and an approval imports them.
 *
 * A cash register, a card provider or a payroll system can mail its verifikat
 * as an SIE file (often `.si`, declared application/octet-stream) every day.
 * The inbox refused every one of them as a file type it does not take, so a
 * person fetched each file and read it in by hand.
 *
 * Staged, never committed, and no rule per sender: anyone can mail to the
 * address and a From header proves nothing, so a person approves every file,
 * in the app and never through a key or an agent (requiresWebApproval,
 * pending-operations/risk-tiers.ts). The approver sees the sender, the file
 * and every verifikat it would add: a file with more than fits such a reading
 * is refused, and so is one past a company's number of waiting files.
 *
 * What is staged is the import_sie operation an agent stages, checked by the
 * rules the import itself refuses by (checkSIEJob), so a file the import
 * would not take (a locked year, an account without a target, another
 * organisation's number, nothing new) is refused here with that reason
 * instead of waiting for an approval that cannot succeed.
 *
 * The proposal creates no fiscal year, books no ingående balans from the
 * file's #IB, and renames no account. A year that already holds an import takes the file as a top-up
 * (sie-append.ts); a year that holds none takes it as its first import. Which
 * of the two is decided again at approval (mailedSIETopsUp): two daily files
 * can wait at once, and the first one approved is what the second tops up.
 *
 * The file itself is what the proposal keeps (params.file_base64), and what
 * the approved import archives: a received electronic record is kept in the
 * format and with the content it had when it came (BFL 7 kap 1 §).
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { toEntryPreview } from '@/lib/bookkeeping/entry-preview'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { storableText } from '@/lib/invariants/storable-text'
import { createLogger } from '@/lib/logger'
import { APPEND_IF_IMPORTED, INBOX_MAIL_ACTOR_LABEL } from '@/lib/pending-operations/inbox-proposal-actor'
import { insertStagedOperation } from '@/lib/pending-operations/stage'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import type { ReceivedMailDoorId } from '@/lib/intake/received-mail'
import { mappingsToMap } from './account-mapper'
import { checkSIEImportAdmission, NO_MATCHING_FISCAL_YEAR, type SIEAdmissionRefusal } from './sie-admission'
import { sieAccountsCarryingAnyAmount, sieAccountsOfferedForMapping } from './sie-amounts-without-target'
import {
  appendInvalidRefusal,
  appendVoucherImbalance,
  emptiedSentence,
  invalidSkippedVouchers,
  lockDateRefusal,
  namedRefs,
  takenNumberSentence,
  type SIEAppendConflict,
  type SIEAppendGroupResult,
} from './sie-append'
import { class9OffZeroNoticeOf } from './sie-class9'
import { closedPeriodRefusal, loadMappings, prepareSIEVouchers, seriesNumberedInOrder } from './sie-import'
import type { SIEPreparedEntry } from './sie-job-contract'
import { withoutTargetWarnings } from './sie-job-preview'
import {
  acceptsSIEJobs,
  checkSIEJob,
  resolveSIEFiscalYear,
  sieAdmissionRefusalError,
  sieAppendRefusalError,
  SIEJobValidationError,
  voucherDate,
  type CheckedSIEJob,
  type SIEJobOptions,
} from './sie-jobs'
import { decodeBuffer, detectEncoding, jumpsTooWideToHold, MAX_HELD_NUMBERS, parseSIEFile } from './sie-parser'
import { remappedSIEAccounts, remappedSIEAccountsText, suggestSIEMappings } from './sie-preview-mappings'
import { splitVouchersByMonth, voucherMonthsTold } from './sie-voucher-months'
import { isVoucherOnlySIE } from './sie-voucher-only'
import type { AccountMapping, ParsedSIEFile } from './types'

const log = createLogger('import/sie-mail-proposal')

/**
 * The largest mailed file that becomes a proposal, and how many may wait at
 * once: the file is kept on the proposal, the approval page reads every
 * waiting one, and anyone can mail to the address. A day of cash sales is a
 * few kB; a whole year's export goes through the import page.
 */
export const MAILED_SIE_MAX_BYTES = 128 * 1024
export const MAILED_SIE_MAX_WAITING = 60

/**
 * The most a proposal may show, as stored JSON. Every list of proposals
 * carries what each one shows, at most a hundred in one answer, and the
 * platform sends no answer over 4.5 MB: past this, a hundred mailed files,
 * waiting or decided, would leave the approval page empty. Some 80 verifikat
 * of three rows fit.
 */
export const MAILED_SIE_MAX_SHOWN_BYTES = 40_000

/** The most verifikat one proposal may hold: each is listed for the approver, so none is added unseen. */
export const MAILED_SIE_MAX_VOUCHERS = 200

/**
 * What the books can hold of a source number: the append matches a number of
 * at most nine digits (sie_append_plan). Past that the approved import would
 * never know the verifikat again.
 */
const MAX_SOURCE_NUMBER = 999_999_999

/** The sender and the subject are the mail's to choose, so the card shows no more than this of them. */
const MAX_MAIL_TEXT = 200

/** How much of a file is read to tell whether it is SIE at all. */
const SNIFF_BYTES = 64 * 1024

/** A placeholder batch id for the preview, as the append planner's. */
const PREVIEW_IMPORT_ID = '00000000-0000-0000-0000-000000000000'

const IMPORT_PAGE = 'Bokföring > Import och flytt > SIE-fil'

export interface MailedSIEFile {
  filename: string
  bytes: ArrayBuffer
  /** The mail provider's ids: one attachment of one mail is proposed once. */
  emailId: string
  attachmentId: string
  from: string | null
  subject: string | null
  /**
   * The mail door, when it is a connected mailbox: recorded with the mail's
   * ids and named on the card. Absent for the intake address, whose
   * proposals read as they always have. A person's uploaded mail proposes
   * nothing (uploadedMailSIERefusal).
   */
  door?: 'mailbox'
}

/** Where the mail came from, as the card's first note says it. */
const MAIL_DOOR_NOTE: Record<Exclude<ReceivedMailDoorId, 'upload'>, string> = {
  intake_email: 'Filen kom i ett mejl till bolagets inkorgsadress, som vem som helst kan skicka till, och avsändaren i ett mejl går att förfalska.',
  mailbox: 'Filen kom i ett mejl i en ansluten brevlåda, och avsändaren i ett mejl går att förfalska.',
}

/**
 * The row an SIE file leaves when it came in a mail a person uploaded, or
 * null when the file is no SIE despite its name (it is then refused like any
 * other file). Such a file is not proposed: the upload runs as the person,
 * and only the system stages a mailed file's proposal. It is read in where
 * SIE files are, as a file too large to propose is.
 */
export function uploadedMailSIERefusal(bytes: ArrayBuffer): string | null {
  return isSIE(bytes) ? `SIE-filen lästes inte in. Läs in den under ${IMPORT_PAGE}.` : null
}

export type MailedSIEOutcome =
  /** Named like an SIE file but holds none: the caller treats it as any other file. */
  | { outcome: 'not_sie' }
  | { outcome: 'proposed'; operationId: string }
  /** The same attachment, or the same file, already waits for an approval. */
  | { outcome: 'duplicate'; operationId: string }
  /** The import would not take the file; `message` is Swedish, for the inbox row. */
  | { outcome: 'refused'; message: string }

/** A refusal of the file itself, worded for the reader. */
class MailedSIERefusal extends Error {}

/**
 * The records one of which every SIE 4 file opens with. Blanks before the
 * record, never line breaks: a pattern that runs over them takes quadratic
 * time on a file of empty lines, and anyone can mail one.
 */
const SIE_RECORD = /^[ \t]*#(FLAGGA|PROGRAM|FORMAT|GEN|SIETYP|FNAMN|ORGNR|RAR|KONTO|VER)\b/im

const textOf = (bytes: ArrayBuffer): string => decodeBuffer(bytes, detectEncoding(bytes))

/** Whether the bytes are an SIE file, whatever the file is called. No SIE file holds U+0000, which Postgres refuses in jsonb. */
function isSIE(bytes: ArrayBuffer): boolean {
  return SIE_RECORD.test(textOf(bytes.slice(0, SNIFF_BYTES))) && !new Uint8Array(bytes).includes(0)
}

/**
 * The file a staged proposal holds, for the approval: its text, and the bytes
 * as they were mailed, which the import archives. Null for an import that did
 * not come in a mail.
 */
export function mailedSIEFileOf(params: Record<string, unknown>): { content: string; original: File } | null {
  if (params.on_existing_year !== APPEND_IF_IMPORTED || typeof params.file_base64 !== 'string') return null
  const bytes = new Uint8Array(Buffer.from(params.file_base64, 'base64'))
  return { content: textOf(bytes.buffer), original: new File([bytes], String(params.filename ?? 'sie-fil.se')) }
}

/**
 * What the year the file belongs to holds. A file with balances counts as one
 * for an imported year: read in as a year's first file without its balances
 * it would stand in the way of the real import, so it is only ever a top-up,
 * and is refused when there is no import to add to
 * (SIE_IMPORT_APPEND_NO_BASE).
 */
async function yearHolds(
  supabase: SupabaseClient,
  companyId: string,
  parsed: ParsedSIEFile,
): Promise<'import' | 'no_import' | SIEAdmissionRefusal> {
  if (!isVoucherOnlySIE(parsed)) return 'import'
  await resolveSIEFiscalYear(supabase, companyId, parsed)
  // Before the admission, whose precheck refuses the same year as a plain
  // validation error: an approval refused so is used up, where a closed or
  // locked year is the books' to open (SIE_IMPORT_PERIOD_LOCKED keeps the
  // proposal waiting), as a top-up's plan refuses it.
  await refuseClosedYear(supabase, companyId, parsed.stats.fiscalYearStart!)
  const { fiscalYear, refusal } = await checkSIEImportAdmission(
    supabase,
    companyId,
    { start: parsed.stats.fiscalYearStart!, end: parsed.stats.fiscalYearEnd! },
    { importOpeningBalances: false, createFiscalPeriod: false },
  )
  if (fiscalYear.verdict === 'conflict' || fiscalYear.verdict === 'invalid') throw new SIEJobValidationError(fiscalYear.message)
  if (!refusal) return 'no_import'
  return refusal.reason === 'existing_import' ? 'import' : refusal
}

/**
 * Whether an approval of a mailed file tops up its year (true) or imports the
 * file as the year's first (false). An import still running answers as the
 * import job itself would (SIE_IMPORT_UNFINISHED, which keeps the proposal
 * waiting): until it is done nobody knows which of the two it is.
 */
export async function mailedSIETopsUp(
  supabase: SupabaseClient, companyId: string, content: string, mappings: AccountMapping[],
): Promise<boolean> {
  const parsed = parseSIEFile(content)
  const held = await yearHolds(supabase, companyId, parsed)
  if (typeof held !== 'string') throw sieAdmissionRefusalError(held)
  // A top-up's plan refuses a date behind the company's lock date at the
  // approval; a year's first file has no plan, so it is asked here, as at
  // staging. Its first verifikat with an amount and a target for every account
  // is the one the job books first.
  if (held === 'no_import') {
    const targets = mappingsToMap(mappings)
    const first = parsed.vouchers
      .filter((voucher) => voucher.lines.some((line) => line.amount !== 0) && voucher.lines.every((line) => targets.get(line.account)))
      .map(voucherDate)
      .sort()[0]
    if (first) await refuseLockedDate(supabase, companyId, first)
  }
  return held === 'import'
}

/**
 * Refuses a file whose fiscal year (the one holding `day`) takes no verifikat:
 * closed, klarmarkerad or locked, in the import's own sentence
 * (closedPeriodRefusal), with the code a top-up's plan refuses it with
 * (SIE_IMPORT_PERIOD_LOCKED), which keeps a waiting proposal until the year
 * opens.
 */
async function refuseClosedYear(supabase: SupabaseClient, companyId: string, day: string): Promise<void> {
  const { data: period, error } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed, locked_at, closed_externally, closing_entry_id')
    .eq('company_id', companyId)
    .lte('period_start', day)
    .gte('period_end', day)
    .maybeSingle()
  if (error) throw dbError(error, 'mailed SIE file: the fiscal year could not be read')
  const year = period as ({ id: string } & Parameters<typeof closedPeriodRefusal>[0]) | null
  const closed = year ? closedPeriodRefusal(year) : null
  if (year && closed) {
    throw sieAppendRefusalError({ code: 'SIE_IMPORT_PERIOD_LOCKED', message: closed, details: { fiscal_period_id: year.id } })
  }
}

/** Refuses a first verifikat (`first`) behind the company's lock date, as a top-up's plan does. */
async function refuseLockedDate(supabase: SupabaseClient, companyId: string, first: string): Promise<void> {
  const lock = await resolvePeriodLockForDate(supabase, companyId, first)
  // Says nothing of the file: the mail is tried again (isOutage).
  if (lock.status.lookup_failed) throw Object.assign(new Error('mailed SIE file: the company lock date could not be read'), { outage: true })
  if (lock.layer === 'company_lock_date') {
    throw sieAppendRefusalError(lockDateRefusal(lock.status.lock_date ?? first, first))
  }
}

/** What a mailed file may do, whichever way it is imported. */
function jobOptions(filename: string, append: boolean): SIEJobOptions {
  return {
    filename,
    createFiscalPeriod: false,
    importOpeningBalances: false,
    importTransactions: true,
    updateAccountNames: false,
    onlyUsedAccounts: true,
    ...(append ? { onExistingPeriod: 'append' as const } : {}),
  }
}

async function mappingsFor(supabase: SupabaseClient, companyId: string, parsed: ParsedSIEFile): Promise<AccountMapping[]> {
  const accounts = sieAccountsOfferedForMapping(parsed.accounts, sieAccountsCarryingAnyAmount(parsed))
  return suggestSIEMappings(parsed, BAS_REFERENCE, await loadMappings(supabase, companyId), accounts).mappings
}

/**
 * The verifikat an approval would add, as the job prepares them. A top-up's
 * plan has refused what it cannot add and says which are already booked; a
 * year's first file is held to the same bar here (balanced to the öre, every
 * account with a target, no date behind the lock date; the year's being open
 * is asked before, in yearHolds), where the import itself would skip such a
 * verifikat or stop half-way.
 */
async function entriesToAdd(supabase: SupabaseClient, companyId: string, checked: CheckedSIEJob): Promise<SIEPreparedEntry[]> {
  const { appendPlan } = checked
  // A top-up books rows in the month they are dated when the year's last file from the program was read in so.
  const accountMap = mappingsToMap(checked.mappings)
  const parsed = checked.options.splitVouchersByMonth ? splitVouchersByMonth(checked.parsed, accountMap) : checked.parsed
  const prepared = prepareSIEVouchers(parsed, accountMap, 'B', PREVIEW_IMPORT_ID, {
    startOrdinal: 0,
    accountIds: new Map(),
    // A first import holds the numbers the file skips; a top-up never does.
    ...(appendPlan ? {} : { numberedInOrder: new Set(seriesNumberedInOrder(parsed.vouchers)) }),
  })
  if (appendPlan) {
    const added = new Set(appendPlan.vouchers.filter((voucher) => voucher.verdict === 'new').map((voucher) => voucher.sourceOrdinal))
    return prepared.preparedEntries.filter((entry) => added.has(entry.sourceOrdinal))
  }
  const invalid: SIEAppendGroupResult['invalid'] = [
    ...invalidSkippedVouchers(prepared.skippedDetails),
    ...prepared.preparedEntries.flatMap((entry): SIEAppendGroupResult['invalid'] =>
      appendVoucherImbalance(parsed.vouchers[entry.sourceOrdinal], accountMap) !== 0
        ? [{ sourceId: entry.sourceId, reason: 'unbalanced' }]
        : []),
  ]
  if (invalid.length > 0) throw sieAppendRefusalError(appendInvalidRefusal(invalid))
  if (prepared.preparedEntries.length === 0) throw new MailedSIERefusal('Filen innehåller inga verifikationer med belopp.')
  await refuseLockedDate(supabase, companyId, prepared.preparedEntries.map((entry) => entry.date).sort()[0])
  if (jumpsTooWideToHold(parsed.vouchers).length > 0 || heldNumbers(prepared.preparedEntries) > MAX_HELD_NUMBERS) {
    throw new MailedSIERefusal(`Numren på filens verifikationer ligger för långt ifrån varandra för att läsas in från ett mejl. Läs in filen under ${IMPORT_PAGE} i stället.`)
  }
  return prepared.preparedEntries
}

const heldNumbers = (entries: readonly SIEPreparedEntry[]): number =>
  entries.reduce((sum, entry) => sum + (entry.numberGap?.count ?? 0), 0)

const FIX_AT_SOURCE = 'Rätta det i systemet som skickade filen och mejla den igen.'

/** The ids a refusal's details name, as its own sentence lists them. */
const idsIn = (rows: unknown, key: string): string =>
  namedRefs((Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []).map((row) => String(row[key])))

function mailedConflict(conflicts: readonly SIEAppendConflict[]): string {
  const changed = conflicts.filter((conflict) => !conflict.emptied && !conflict.otherImport)
  return [
    changed.length ? `Filen har verifikationer med samma nummer som redan bokförda men med annat innehåll: ${idsIn(changed, 'sourceId')}. ` +
      'Varje ny verifikation behöver ett eget nummer i sin serie, så ett system som börjar om sin numrering för varje fil kan inte läsas in härifrån.' : null,
    takenNumberSentence(conflicts),
    emptiedSentence(conflicts),
  ].filter(Boolean).join(' ')
}

/**
 * The refusal's Swedish sentence, or null for a failure on our side. The
 * import's own sentences speak to someone at the import page, who can map an
 * account or replace the year's import: here the reader has a file someone
 * mailed, so a refusal whose way out lies there is worded anew.
 */
function refusalOf(error: unknown, parsed: ParsedSIEFile | null): string | null {
  if (error instanceof MailedSIERefusal) return error.message
  if (!(error instanceof SIEJobValidationError)) return null
  const details = error.details ?? {}
  switch (error.code) {
    // Without the numbers: an enskild firma's is the owner's personnummer, and
    // the sentence is stored on the inbox row.
    case 'SIE_IMPORT_ORG_NUMBER_MISMATCH':
      return `Filen är märkt med ett annat organisationsnummer än bolagets. Hör den ändå hit, läs in den under ${IMPORT_PAGE}.`
    case 'SIE_IMPORT_APPEND_NO_BASE':
      return details.reason === 'legacy_import' || !parsed || isVoucherOnlySIE(parsed)
        ? error.message
        : `Filen innehåller balanser, inte bara verifikationer, och räkenskapsåret har ingen SIE-import att lägga till dem i. Läs in filen under ${IMPORT_PAGE}.`
    case 'SIE_IMPORT_APPEND_CONFLICT':
      return mailedConflict(details.conflicts as SIEAppendConflict[])
    case 'SIE_IMPORT_APPEND_INVALID_VOUCHERS':
      return `Filen har verifikationer som inte balanserar på öret eller saknar konton: ${idsIn(details.vouchers, 'sourceId')}. ${FIX_AT_SOURCE}`
    case 'SIE_IMPORT_UNMAPPED_ACCOUNTS':
      return `Filen använder konton som saknar målkonto: ${idsIn(details.accounts_without_target, 'account')}. ` +
        `Läs in filen en gång under ${IMPORT_PAGE} och välj målkonton där, så gäller valen även för nästa fil.`
    case 'SIE_IMPORT_APPEND_NOTHING_NEW':
      return Number(details.possible_duplicates ?? 0) > 0
        ? `Filens verifikationer ser redan ut att vara bokförda (samma datum, konton och belopp). Ska de bokföras ändå, läs in filen under ${IMPORT_PAGE}.`
        : 'Filens verifikationer är redan bokförda.'
    case 'SIE_IMPORT_PERIOD_LOCKED':
      return `${error.message} Mejla filen igen när det är åtgärdat.`
    // Its reader's sentence is the registry's: the error was not marked user-facing.
    case 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS':
      return getErrorEntry(error.code)?.message_sv ?? error.message
    default:
      if (details.rows_in_year) return `${error.message} Valet finns när filen läses in under ${IMPORT_PAGE}.`
      return error.message === NO_MATCHING_FISCAL_YEAR
        ? 'Filen gäller ett räkenskapsår som inte finns här. Skapa det under Inställningar > Bokföring och skatt > Räkenskapsår och mejla filen igen.'
        : error.message
  }
}

/** An open or running proposal for this very attachment, or for a file with the same bytes. */
async function openProposal(
  supabase: SupabaseClient,
  companyId: string,
  params: Record<string, unknown>,
  statuses: readonly string[] | null,
): Promise<string | null> {
  let query = supabase
    .from('pending_operations')
    .select('id')
    .eq('company_id', companyId)
    .eq('operation_type', 'import_sie')
    .contains('params', params)
  if (statuses) query = query.in('status', [...statuses])
  const { data, error } = await query.limit(1)
  if (error) throw dbError(error, 'mailed SIE file: the proposal lookup failed')
  return (data as Array<{ id: string }> | null)?.[0]?.id ?? null
}

/** How many mailed SIE files wait for an approval. */
async function waitingMailedFiles(supabase: SupabaseClient, companyId: string): Promise<number> {
  const { count, error } = await supabase
    .from('pending_operations')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('operation_type', 'import_sie')
    .eq('actor_label', INBOX_MAIL_ACTOR_LABEL)
    .eq('status', 'pending')
  if (error) throw dbError(error, 'mailed SIE file: the waiting proposals could not be counted')
  return count ?? 0
}

/**
 * Stage the import of one mailed SIE file. `userId` is the member the row is
 * staged under (the inbox's own: the company's owner). Throws only on a
 * failure on our side, which the caller records as one the mail may be sent
 * again for.
 */
export async function proposeMailedSIEFile(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  file: MailedSIEFile,
): Promise<MailedSIEOutcome> {
  if (!isSIE(file.bytes)) return { outcome: 'not_sie' }
  if (file.bytes.byteLength > MAILED_SIE_MAX_BYTES) {
    return { outcome: 'refused', message: `Filen är för stor för att läsas in från ett mejl. Läs in den under ${IMPORT_PAGE}.` }
  }
  // A pause of the imports is ours and passes: the mail may be sent again.
  if (!acceptsSIEJobs()) throw new Error('mailed SIE file: new SIE imports are paused')

  // A redelivered mail: the attachment was proposed already, whatever a
  // person has decided since.
  const mail = { email_id: file.emailId, attachment_id: file.attachmentId, ...(file.door ? { door: file.door } : {}) }
  const delivered = await openProposal(supabase, companyId, { mail }, null)
  if (delivered) return { outcome: 'duplicate', operationId: delivered }
  // The same file mailed twice: one card to approve. A file that has been
  // approved is recognised by its verifikat instead.
  const bytes = Buffer.from(file.bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const waiting = await openProposal(supabase, companyId, { file_sha256: sha256 }, ['pending', 'committing'])
  if (waiting) return { outcome: 'duplicate', operationId: waiting }

  if ((await waitingMailedFiles(supabase, companyId)) >= MAILED_SIE_MAX_WAITING) {
    return {
      outcome: 'refused',
      message: `${MAILED_SIE_MAX_WAITING} SIE-filer från mejl väntar redan i Att godkänna. Godkänn eller avvisa dem först och mejla sedan filen igen.`,
    }
  }

  let parsed: ParsedSIEFile | null = null
  try {
    const content = textOf(file.bytes)
    parsed = parseSIEFile(content)
    if (parsed.vouchers.length === 0) throw new MailedSIERefusal('Filen innehåller inga verifikationer.')
    if (parsed.vouchers.length > MAILED_SIE_MAX_VOUCHERS) {
      throw new MailedSIERefusal(
        `Filen innehåller ${parsed.vouchers.length} verifikationer, fler än de ${MAILED_SIE_MAX_VOUCHERS} som går att granska i ett förslag. Läs in den under ${IMPORT_PAGE}.`,
      )
    }
    const tooLong = parsed.vouchers.filter((voucher) => voucher.number > MAX_SOURCE_NUMBER)
    if (tooLong.length > 0) {
      throw new MailedSIERefusal(
        `Filen har verifikationsnummer med fler än nio siffror, som inte går att läsa in: ${namedRefs(tooLong.map((v) => `${v.series}${v.number}`))}. ${FIX_AT_SOURCE}`,
      )
    }
    // An import still running leaves it open which way this one goes: the
    // preview then lists the whole file, and the approval decides.
    const held = await yearHolds(supabase, companyId, parsed)
    const append = held === 'import'
    const mappings = await mappingsFor(supabase, companyId, parsed)
    const checked = await checkSIEJob(supabase, companyId, content, mappings, jobOptions(file.filename, append))
    const entries = await entriesToAdd(supabase, companyId, checked)

    const duplicates = checked.appendPlan?.counts.possibleDuplicates ?? 0
    const remapped = remappedSIEAccounts(checked.parsed, checked.mappings)
    // Class 9 kept off zero is named here too; an append's plan names it.
    const class9Text = append ? null : class9OffZeroNoticeOf(checked.parsed, checked.mappings)
    // So are rows dated in another month than their voucher. A mail has nowhere to choose for them.
    const { voucherMonths } = checked
    const heldCount = heldNumbers(entries)
    const notes = [
      `${MAIL_DOOR_NOTE[file.door ?? 'intake_email']} Godkänn bara om beloppen stämmer med era egna underlag.`,
      // Only a top-up compares the file with what is booked.
      ...(append
        ? []
        : [
            held === 'no_import'
              ? 'Räkenskapsåret har ingen SIE-import sedan tidigare, så filen har inte jämförts med det som redan är bokfört: kontrollera att beloppen inte redan är bokförda. Ska årets bokföring flyttas hit från ett annat program, läs in den före den här filen.'
              : 'En annan SIE-import är inte klar, så filen har inte jämförts med det som redan är bokfört. Det görs när förslaget godkänns.',
          ]),
      ...(heldCount > 0
        ? [`${heldCount} nummer som saknas i filen eller inte bokförs hålls tomma, så att serien följer filens numrering.`]
        : []),
      ...(duplicates > 0
        ? [`${duplicates} av filens verifikationer ser redan ut att vara bokförda (samma datum, konton och belopp) och läggs inte till.`]
        : []),
      ...(remapped.length > 0 ? [remappedSIEAccountsText(remapped)] : []),
      ...(class9Text ? [class9Text] : []),
      ...(voucherMonths ? voucherMonthsTold(voucherMonths, append).map(({ text }) => text) : []),
      ...(checked.appendPlan ? checked.appendPlan.warnings : withoutTargetWarnings(checked.parsed, checked.mappings)),
    ]

    const previewData = {
      file_name: file.filename,
      // After the cut: one through an emoji leaves half of it, which the database refuses.
      email_from: storableText(file.from?.slice(0, MAX_MAIL_TEXT) ?? '') || null,
      email_subject: storableText(file.subject?.slice(0, MAX_MAIL_TEXT) ?? '') || null,
      voucher_count: entries.length,
      journal_entries: entries.map((entry) => ({
        ...toEntryPreview({
          entry_date: entry.date,
          description: entry.description,
          source_type: 'import',
          lines: entry.lines.map((line) => ({ ...line, line_description: line.line_description ?? undefined })),
        }),
        // The same English sentence on every verifikat, which no card shows.
        note: undefined,
        voucher_series: entry.series,
      })),
      will: 'add the file\'s new vouchers to the fiscal year; no opening balance, no fiscal year and no account name is changed',
    }
    const complianceNote = notes.join(' ')
    if (Buffer.byteLength(JSON.stringify({ previewData, complianceNote })) > MAILED_SIE_MAX_SHOWN_BYTES) {
      throw new MailedSIERefusal(`Filen innehåller mer än vad som går att granska i ett förslag. Läs in den under ${IMPORT_PAGE}.`)
    }

    const { row } = await insertStagedOperation(
      supabase,
      {
        companyId,
        userId,
        operationType: 'import_sie',
        title: stagedTitle('import_sie')`SIE-import: ${file.filename}`,
        params: {
          file_base64: bytes.toString('base64'),
          filename: file.filename,
          mappings: checked.mappings,
          create_fiscal_period: false,
          import_opening_balances: false,
          import_transactions: true,
          update_account_names: false,
          only_used_accounts: true,
          on_existing_year: APPEND_IF_IMPORTED,
          // Rows dated in another month are booked as the card shows them, whatever the year's imports have done by the approval.
          ...(voucherMonths ? { split_vouchers_by_month: voucherMonths.byMonth } : {}),
          file_sha256: sha256,
          mail,
        },
        previewData,
        actor: { type: 'system', label: INBOX_MAIL_ACTOR_LABEL },
        dateForPeriodCheck: entries[0]?.date,
        complianceNote,
      },
      log,
    )
    return { outcome: 'proposed', operationId: row.id }
  } catch (error) {
    const message = refusalOf(error, parsed)
    if (message === null) throw error
    return { outcome: 'refused', message }
  }
}
