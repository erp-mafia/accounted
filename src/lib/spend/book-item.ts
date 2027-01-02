import { createHash } from 'node:crypto'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { loadBookableAccounts } from '@/lib/bookkeeping/bookable-accounts'
import { fiscalPeriodForBooking, fiscalPeriodForPreview, withOpenedFiscalYear } from '@/lib/bookkeeping/booking-period'
import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import { resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import { toEntryPreview } from '@/lib/bookkeeping/entry-preview'
import { BookkeepingDatabaseError, isBookkeepingError } from '@/lib/bookkeeping/errors'
import type { FiscalYearRange } from '@/lib/bookkeeping/suggest-fiscal-period'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { roundOre, sumOre } from '@/lib/money'
import { previewWarnings } from '@/lib/operations/preview-warnings-note'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { mappingVersion } from '@/lib/posting/mapping-version'
import { postedDespiteCommitError } from '@/lib/posting/commit-recovery'
import { postingPort } from '@/lib/posting/port'
import type { BusinessEventDraft } from '@/lib/posting/types'
import type { CreateJournalEntryInput, CreateJournalEntryLineInput, JournalEntry } from '@/types'
import { linkedEntryCancelled } from './claims'
import {
  buildSpendItemEntry,
  evaluateSpendExpense,
  spendItemDescription,
  spendItemNotes,
  spendPersonbilVatWarning,
  spendPersonbilVatWarningOfSeveral,
  spendRepresentationJson,
  type SpendReason,
  type SpendRepresentationPlan,
} from './evaluate'
import { loadSpendCompanyContext } from './master-data'
import { sameDayRepresentation } from './representation-occasion'
import { resolveSpendSettings } from './settings'
import { evaluationContextFor } from './sync'
import { SPEND_ITEM_SUMMARY_COLUMNS, normalizeItemSummary, type SpendConnectionRow, type SpendItemRow } from './types'

/**
 * Book one spend expense as its verifikat (source_type spend_item), with the
 * receipt files it arrived with linked as underlag.
 *
 * Race-free the same way as POS days (lib/pos-sales/book-day.ts): draft ->
 * conditional claim of the expense row -> commit. The claim also pins the
 * archived answer's hash, so an export that replaced the expense between the
 * read and the claim makes the booking lose instead of posting what the
 * person did not see; the loser's draft is cancelled before it gets a
 * voucher number. A DB index allows one live verifikat per expense on top.
 *
 * The lines are the server's, from the stored expense and the connection's
 * settings, never the caller's. An expense waiting for review books only
 * when the person says they looked (acknowledge_review); a private purchase
 * or cash withdrawal also needs the account the person chose (debit_account),
 * and representation with Swedish VAT the head count and the person's word
 * that it is a meal at a representation (representation_participants,
 * confirm_representation_meal), which a batch never gives.
 */

export interface BookSpendOptions {
  dryRun?: boolean
  /**
   * More than half the VAT on leasing or hiring a personbil (the review
   * reason personbil_vat): Kortköp asks the person, and it waits like any
   * other question. An agent or an integration has nobody at the click (the
   * operations in lib/operations/spend.ts): it books, and the dry run and the
   * answer carry the warning.
   */
  personbilVatAsWarning?: boolean
}

/** Whether an expense waits for a look only over the question the caller is told as a warning instead. */
function asksOnlyPersonbilVat(reasons: readonly Pick<SpendReason, 'code'>[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => reason.code === 'personbil_vat')
}

export interface BookSpendItemInput {
  item_id: string
  /** raw_sha256 of the expense the person reviewed; the booking is refused if it changed since. */
  expected_raw_sha256?: string
  /** lines_sha256 of the verifikat the person reviewed; the booking is refused if the lines would differ now. */
  expected_lines_sha256?: string
  /** Book an expense flagged for review; a person read the reasons. */
  acknowledge_review?: boolean
  /** For a private purchase or a cash withdrawal: the account the debit side books on. */
  debit_account?: string
  /** Representation with Swedish VAT: everyone who took part, the company's own people included, as a person confirmed it. */
  representation_participants?: number
  /** Representation: a person confirmed it is a meal at a representation, the only representation the 300 kr per person cap is for. */
  confirm_representation_meal?: boolean
  /** Representation: the names of those who ate beyond the attendees the provider sent and the card holder. */
  representation_participant_names?: string[]
  /** Representation: a person confirmed it is not the same meal as the card holder's other representation that day. */
  confirm_separate_occasion?: boolean
}

/**
 * The fingerprint of a verifikat's lines, for an approval to pin the lines
 * its preview showed: account, sides, text and dimensions, in order. The
 * lines follow the expense and also the connection's accounts, the VAT
 * registration and the chart, any of which can change between the preview
 * and the approval. Representation pins what its deduction rests on as
 * well: the head count (two counts within the cap book the same amounts),
 * the names added, the other receipts of that day and whether it was
 * confirmed an occasion of its own.
 */
export function spendLinesSha256(
  lines: readonly CreateJournalEntryLineInput[],
  representation?: Pick<SpendRepresentationPlan, 'participants' | 'participantNames' | 'sameDay' | 'separateOccasion'> | null,
): string {
  const canonical = lines.map((line) => [
    line.account_number,
    line.debit_amount,
    line.credit_amount,
    line.line_description ?? '',
    Object.entries(line.dimensions ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ])
  const pinned = representation
    ? {
        lines: canonical,
        representation: {
          participants: representation.participants,
          names: representation.participantNames,
          same_day: representation.sameDay.map((other) => other.item_id).sort(),
          separate_occasion: representation.separateOccasion,
        },
      }
    : canonical
  return createHash('sha256').update(JSON.stringify(pinned)).digest('hex')
}

export interface BookSpendItemResult {
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  amount: number
  linked_documents: number
}

/** The expense as stored (status as written, not normalized) and its connection; 'failed' when a read did not answer. */
async function loadItem(
  ctx: OperationContext,
  itemId: string,
): Promise<{ item: SpendItemRow; connection: Pick<SpendConnectionRow, 'id' | 'provider' | 'provider_name' | 'settings' | 'status'> } | null | 'failed'> {
  const { data: item, error: itemError } = await ctx.supabase
    .from('spend_items')
    .select(`${SPEND_ITEM_SUMMARY_COLUMNS}, expense`)
    .eq('id', itemId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // A failed read is not a missing expense.
  if (itemError) {
    ctx.log.error('spend item read for booking failed', itemError, { itemId })
    return 'failed'
  }
  if (!item) return null
  const { data: connection, error: connectionError } = await ctx.supabase
    .from('spend_connections')
    .select('id, provider, provider_name, settings, status')
    .eq('id', (item as { connection_id: string }).connection_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (connectionError) {
    ctx.log.error('spend connection read for booking failed', connectionError, { itemId })
    return 'failed'
  }
  if (!connection) return null
  return {
    item: item as unknown as SpendItemRow,
    connection: connection as unknown as Pick<SpendConnectionRow, 'id' | 'provider' | 'provider_name' | 'settings' | 'status'>,
  }
}

/**
 * A link left behind by a booking that failed after its claim (the draft is
 * cancelled) is no booking: clear it, only while it still names that draft,
 * so the expense can be booked. A dry run only reads. Answers whether the
 * expense is free to book now; 'failed' when that could not be read.
 */
async function releaseCancelledClaim(
  ctx: OperationContext,
  item: SpendItemRow,
  options: { dryRun?: boolean },
): Promise<boolean | 'failed'> {
  if (!item.journal_entry_id) return true
  const admin = createServiceClientNoCookies()
  const cancelled = await linkedEntryCancelled(admin, ctx.companyId, item.journal_entry_id)
  if (cancelled !== true) return cancelled
  if (options.dryRun) return true
  const { error } = await admin
    .from('spend_items')
    .update({ journal_entry_id: null })
    .eq('id', item.id)
    .eq('journal_entry_id', item.journal_entry_id)
  if (error) {
    ctx.log.error('spend item link to a cancelled draft could not be cleared', error, { itemId: item.id, entryId: item.journal_entry_id })
    return 'failed'
  }
  ctx.log.warn('spend item link to a cancelled draft cleared before booking', { itemId: item.id, entryId: item.journal_entry_id })
  return true
}

/** Link the expense's receipts to the committed verifikat. Never throws: a missing underlag surfaces on the worklist. */
async function linkReceipts(ctx: OperationContext, item: SpendItemRow, entryId: string): Promise<number> {
  let linked = 0
  const admin = createServiceClientNoCookies()
  for (const documentId of item.document_ids) {
    try {
      // The provider delivered the receipt with the expense: the pairing came over from its records.
      await linkToJournalEntry(admin, ctx.companyId, documentId, entryId, linkBasisColumns('import_carried_over'))
      linked += 1
    } catch (err) {
      ctx.log.error('failed to link a spend receipt', err as Error, { itemId: item.id, documentId, journalEntryId: entryId })
    }
  }
  return linked
}

/**
 * The business event of a booked spend expense (kind purchase.spend_expense),
 * for the posting port: recorded while POSTING_EVENTS is shadow or strict,
 * never built while it is off. Pure. The expense's own row is named by the
 * verifikat's source_id (no typed handle yet); the first receipt is the
 * underlag the person saw.
 */
export function spendItemBusinessEvent(item: SpendItemRow, deductibleVat: number, linkBasis: LinkBasisColumns): BusinessEventDraft {
  const vatSek = resolveSekAmountOrNull(Math.abs(deductibleVat), null, item.currency, null)
  return {
    kind: 'purchase.spend_expense',
    category: null,
    occurredOn: item.expense_date,
    currency: item.currency,
    amount: Math.abs(item.amount),
    amountSek: resolveSekAmountOrNull(Math.abs(item.amount), null, item.currency, null),
    taxAmounts: vatSek !== null && vatSek > 0 ? [{ tax: 'vat', treatment: null, amount_sek: vatSek }] : [],
    evidence: {
      direction: item.amount < 0 ? 'in' : 'out',
      ...(item.document_ids[0] ? { document_id: item.document_ids[0] } : {}),
      link_basis: linkBasis.link_basis,
      link_evidence: linkBasis.link_evidence ?? undefined,
    },
    pendingOperationId: linkBasis.link_evidence?.pending_operation_id ?? null,
    mappingVersion: mappingVersion('spendExpense'),
    jurisdiction: 'SE',
  }
}

export async function bookSpendItem(
  ctx: OperationContext,
  input: BookSpendItemInput,
  options: BookSpendOptions = {},
): Promise<OperationOutcome<BookSpendItemResult>> {
  const { supabase, companyId, userId, log } = ctx
  const loaded = await loadItem(ctx, input.item_id)
  if (loaded === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  if (!loaded) return { ok: false, code: 'SPEND_ITEM_NOT_FOUND', details: { item_id: input.item_id } }
  const { connection } = loaded

  const free = await releaseCancelledClaim(ctx, loaded.item, options)
  if (free === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  if (!free) return { ok: false, code: 'SPEND_ITEM_ALREADY_BOOKED', details: { journal_entry_id: loaded.item.journal_entry_id } }
  const item = normalizeItemSummary({ ...loaded.item, journal_entry_id: null })
  if (item.status === 'rejected' || item.status === 'no_entry') {
    return { ok: false, code: 'SPEND_ITEM_NOT_BOOKABLE', details: { status: item.status, reasons: item.reasons } }
  }
  // Received means its receipts are stored and the provider is answered (lib/spend/sync.ts acknowledge).
  if (item.ack_outcome !== 'received') return { ok: false, code: 'SPEND_ITEM_NOT_RECEIVED', details: { item_id: item.id } }
  if (input.expected_raw_sha256 && input.expected_raw_sha256 !== item.raw_sha256) {
    return { ok: false, code: 'SPEND_ITEM_CHANGED', details: { raw_sha256: item.raw_sha256 } }
  }

  // Everything up to the preview reads what the member may read; only the
  // claim, the booked mark and the receipt links need the server.
  const settings = resolveSpendSettings(connection.settings)
  const company = await loadSpendCompanyContext(supabase, companyId)
  const isBookableAccount = await loadBookableAccounts(supabase, companyId)
  const evaluation = evaluateSpendExpense(
    item.expense,
    await evaluationContextFor(supabase, companyId, item.expense, { isBookableAccount, company, settings, providerName: connection.provider_name }),
  )
  if (evaluation.status === 'rejected') {
    // Something changed since it arrived (the period was locked, an account was turned off).
    const reason = evaluation.reasons[0]
    if (reason?.code === 'period_locked') return { ok: false, code: 'PERIOD_LOCKED', details: { entry_date: item.expense_date } }
    return { ok: false, code: 'SPEND_ITEM_NEEDS_REVIEW', details: { reasons: evaluation.reasons } }
  }
  if (evaluation.status === 'no_entry') return { ok: false, code: 'SPEND_ITEM_NOT_BOOKABLE', details: { status: 'no_entry' } }
  const personbilVat = options.personbilVatAsWarning ? spendPersonbilVatWarning(item.expense, company.vatRegistered) : null
  const waits = evaluation.status === 'review' && !(options.personbilVatAsWarning && asksOnlyPersonbilVat(evaluation.reasons))
  if (waits && !input.acknowledge_review) {
    return { ok: false, code: 'SPEND_ITEM_NEEDS_REVIEW', details: { reasons: evaluation.reasons } }
  }
  if (input.debit_account && !isBookableAccount(input.debit_account)) {
    return { ok: false, code: 'SPEND_DEBIT_ACCOUNT_UNKNOWN', details: { account: input.debit_account } }
  }

  // The cap is per occasion: the card holder's other representation that day decides whether it books here.
  const sameDay = await sameDayRepresentation(supabase, companyId, item, log)
  if (sameDay === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  const plan = buildSpendItemEntry(item.expense, {
    settings,
    vatRegistered: company.vatRegistered,
    chart: await fetchChartVatTreatments(supabase, companyId),
    providerName: connection.provider_name,
    ...(input.debit_account ? { debitAccount: input.debit_account } : {}),
    ...(input.representation_participants !== undefined ? { representationParticipants: input.representation_participants } : {}),
    ...(input.confirm_representation_meal !== undefined ? { representationMealConfirmed: input.confirm_representation_meal } : {}),
    ...(input.representation_participant_names ? { representationParticipantNames: input.representation_participant_names } : {}),
    representationSameDay: sameDay,
    ...(input.confirm_separate_occasion !== undefined ? { representationSeparateOccasion: input.confirm_separate_occasion } : {}),
  })
  if (plan.problems.length > 0) {
    const has = (...codes: string[]) => plan.problems.some((p) => codes.includes(p.code))
    const code = has('reverse_charge_not_registered')
      ? 'SPEND_ITEM_REVERSE_CHARGE_NOT_REGISTERED'
      : has('representation_vat')
        ? 'SPEND_ITEM_REPRESENTATION_VAT'
        : has('representation_names_too_long')
          ? 'SPEND_ITEM_REPRESENTATION_NAMES_TOO_LONG'
          : has('representation_participants_needed')
            ? 'SPEND_ITEM_REPRESENTATION_PARTICIPANTS_REQUIRED'
            : has('representation_names_needed')
              ? 'SPEND_ITEM_REPRESENTATION_NAMES_REQUIRED'
              : has('representation_meal_unconfirmed')
                ? 'SPEND_ITEM_REPRESENTATION_MEAL_UNCONFIRMED'
                : has('representation_occasion_unconfirmed')
                  ? 'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED'
                  : has('reverse_charge_without_receipt', 'reverse_charge_mixed_signs')
                    ? 'SPEND_ITEM_REVERSE_CHARGE_HELD'
                    : has('counter_account_needed')
                      ? 'SPEND_DEBIT_ACCOUNT_REQUIRED'
                      : 'SPEND_ITEM_NEEDS_REVIEW'
    return { ok: false, code, details: { reasons: plan.problems } }
  }
  // The approver saw these lines, and for representation what its deduction
  // rests on: a settings or chart change since makes another verifikat.
  const linesSha256 = spendLinesSha256(plan.lines, plan.representation)
  if (input.expected_lines_sha256 && input.expected_lines_sha256 !== linesSha256) {
    return { ok: false, code: 'SPEND_ITEM_CHANGED', details: { raw_sha256: item.raw_sha256, lines_sha256: linesSha256 } }
  }

  const verdict = await checkPeriodLock(supabase, companyId, item.expense_date)
  if (verdict.locked) return { ok: false, code: 'PERIOD_LOCKED', details: { reason: verdict.reason, entry_date: item.expense_date } }
  const findPeriod = options.dryRun ? fiscalPeriodForPreview : fiscalPeriodForBooking
  const fiscalPeriodId = await findPeriod(supabase, companyId, item.expense_date)
  if (fiscalPeriodId === null) return { ok: false, code: 'SPEND_ITEM_NO_FISCAL_PERIOD', details: { entry_date: item.expense_date } }

  const entryInput: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: item.expense_date,
    description: spendItemDescription(item.expense, connection.provider_name),
    source_type: 'spend_item',
    source_id: item.id,
    notes: spendItemNotes(item.expense, connection.provider_name, plan.representation),
    lines: plan.lines,
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        item_id: item.id,
        expense_date: item.expense_date,
        provider_name: connection.provider_name,
        raw_sha256: item.raw_sha256,
        lines_sha256: linesSha256,
        acknowledged_reasons: waits ? evaluation.reasons : [],
        receipts: item.document_ids.length,
        // Representation: the head count and the part of the VAT deducted, as the approver confirms them.
        ...(plan.representation ? { representation: spendRepresentationJson(plan.representation) } : {}),
        journal_entry: await withOpenedFiscalYear(supabase, companyId, toEntryPreview(entryInput)),
        ...(personbilVat ? { warnings: [personbilVat] } : {}),
      },
    }
  }

  const admin = createServiceClientNoCookies()
  let draft: JournalEntry
  try {
    // Posting port: the engine gets entryInput unchanged; while POSTING_EVENTS
    // is shadow or strict the purchase.spend_expense event is recorded first
    // and linked to the draft, before the claim below and before a voucher
    // number is drawn.
    draft = await postingPort.draftJournalEntry({
      supabase,
      companyId,
      userId,
      // Built only while the port is on: off, the call is the one it was.
      event: () => spendItemBusinessEvent(item, plan.deductibleVat, linkBasisColumns('user_created')),
      input: entryInput,
    })
  } catch (err) {
    // The live-voucher index: another booking of this expense holds a draft or a posted verifikat.
    if (err instanceof BookkeepingDatabaseError && err.pgCode === '23505') {
      return { ok: false, code: 'SPEND_ITEM_ALREADY_BOOKED', details: { item_id: item.id } }
    }
    if (isBookkeepingError(err)) return { ok: false, code: 'SPEND_ITEM_BOOKING_FAILED', error: err }
    log.error('spend item draft failed', err as Error, { itemId: item.id })
    return { ok: false, code: 'SPEND_ITEM_BOOKING_FAILED' }
  }

  // A live draft holds the expense's one-live-verifikat index, so a failed
  // cancel is tried again before it is logged for a person.
  const cancelDraft = async () => {
    const cancel = async () => (await supabase.from('journal_entries').update({ status: 'cancelled' }).eq('id', draft.id).eq('status', 'draft')).error
    const error = (await cancel()) && (await cancel())
    if (error) log.error('spend item draft cleanup failed; the draft holds the expense until it is cancelled', error, { entryId: draft.id })
  }
  // Reads count a linked expense as booked (normalizeItemSummary): the unlink
  // is tried twice and a failure is logged, never silent. A link that stays
  // names a cancelled draft, which the next booking clears (releaseCancelledClaim).
  const unlinkDraft = async () => {
    const unlink = async () => (await admin.from('spend_items').update({ journal_entry_id: null }).eq('id', item.id).eq('journal_entry_id', draft.id)).error
    const error = (await unlink()) && (await unlink())
    if (error) log.error('spend item unlink after a failed booking failed; it points at a cancelled draft', error, { itemId: item.id, entryId: draft.id })
  }

  const { data: claimed, error: claimError } = await admin
    .from('spend_items')
    .update({ journal_entry_id: draft.id })
    .eq('id', item.id)
    .eq('company_id', companyId)
    .is('journal_entry_id', null)
    .eq('raw_sha256', item.raw_sha256)
    .select('id')
  if (claimError || !claimed || claimed.length === 0) {
    if (claimError) {
      // An error does not prove the claim did not apply (its answer can be
      // lost): unlink this draft first, as after a failed commit.
      log.error('spend item claim failed', claimError, { itemId: item.id })
      await unlinkDraft()
      await cancelDraft()
      return { ok: false, code: 'SPEND_ITEM_BOOKING_FAILED' }
    }
    await cancelDraft()
    // Booked by someone else, or replaced by a newer export, since our read.
    const { data: now, error: nowError } = await admin.from('spend_items').select('journal_entry_id, raw_sha256').eq('id', item.id).maybeSingle()
    if (nowError) {
      log.error('spend item re-read after a lost claim failed', nowError, { itemId: item.id })
      return { ok: false, code: 'SPEND_ITEM_BOOKING_FAILED' }
    }
    const current = now as { journal_entry_id: string | null; raw_sha256: string } | null
    if (current?.journal_entry_id) return { ok: false, code: 'SPEND_ITEM_ALREADY_BOOKED', details: { journal_entry_id: current.journal_entry_id } }
    return { ok: false, code: 'SPEND_ITEM_CHANGED', details: { raw_sha256: current?.raw_sha256 ?? null } }
  }

  let committed: JournalEntry | null
  try {
    committed = await postingPort.commitJournalEntry({ supabase, companyId, userId, entryId: draft.id })
  } catch (err) {
    // A commit whose answer was lost may still have posted: a posted verifikat
    // keeps its link (the freeze trigger refuses the unlink anyway).
    const landed = await postedDespiteCommitError(admin, draft.id)
    if (landed) {
      log.warn('spend item commit answered an error but the verifikat is posted', { itemId: item.id, entryId: draft.id })
      committed = landed
    } else {
      await unlinkDraft()
      await cancelDraft()
      if (isBookkeepingError(err)) return { ok: false, code: 'SPEND_ITEM_BOOKING_FAILED', error: err }
      log.error('spend item commit failed', err as Error, { itemId: item.id, entryId: draft.id })
      return { ok: false, code: 'SPEND_ITEM_BOOKING_FAILED' }
    }
  }

  const entryId = committed?.id ?? draft.id
  // Reads count an expense with a verifikat as booked whatever this mark
  // says (normalizeItemSummary, listSpendItems), so a failed mark only
  // leaves booked_at and booked_by unset.
  const { error: markError } = await admin
    .from('spend_items')
    .update({ status: 'booked', booked_at: new Date().toISOString(), booked_by: userId })
    .eq('id', item.id)
    .eq('journal_entry_id', entryId)
  if (markError) log.error('spend item booked mark failed; the verifikat link stands', markError, { itemId: item.id, entryId })

  const linked = await linkReceipts(ctx, item, entryId)
  const warnings: OperationWarning[] = personbilVat ? [personbilVat] : []
  if (linked < item.document_ids.length) {
    warnings.push({
      code: 'SPEND_ITEM_RECEIPT_NOT_LINKED',
      message_sv: 'Verifikatet bokfördes men kvittot kunde inte kopplas. Bifoga det från verifikatet.',
      message_en: 'The voucher was booked but the receipt could not be linked. Attach it from the voucher.',
    })
  }
  return {
    ok: true,
    created: true,
    data: {
      journal_entry_id: entryId,
      voucher_series: committed?.voucher_series ?? null,
      voucher_number: committed?.voucher_number ?? null,
      entry_date: item.expense_date,
      amount: item.amount,
      linked_documents: linked,
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/** A batch says each kind of warning once, a personbil's VAT for all its expenses together; every expense names its own by code. */
function saidOnce(warnings: readonly OperationWarning[]): OperationWarning[] {
  const personbilVat = spendPersonbilVatWarningOfSeveral(warnings.filter((warning): warning is VoucherWarning => warning.code === 'PERSONBIL_VAT_ABOVE_HALF'))
  const first = new Map<string, OperationWarning>()
  for (const warning of warnings) if (!first.has(warning.code)) first.set(warning.code, warning)
  return [...first.values()].map((warning) => (personbilVat && warning.code === personbilVat.code ? personbilVat : warning))
}

/** The most expenses one batch books. */
export const SPEND_BOOK_BATCH_MAX = 50

export interface BookSpendItemsResult {
  /** `warnings`: the codes of what the booking of that expense left for a person (a receipt that could not be linked, a personbil's VAT in full). */
  booked: Array<{ item_id: string; warnings?: string[] } & BookSpendItemResult>
  failed: Array<{ item_id: string; code: string }>
}

/**
 * Book several ready expenses, each as its own verifikat (never a gemensam
 * verifikation: card purchases are separate affärshändelser with their own
 * receipts). Only expenses that need nobody's look book here; the rest are
 * reported back with their code. Each booking stands on its own: one that
 * fails leaves the others booked.
 *
 * With expected_raw_sha256 (a staged approval pins what its preview showed)
 * only those expenses book, each only as that version: one that changed
 * since, or was not in the preview, is reported as SPEND_ITEM_CHANGED.
 * expected_lines_sha256 pins each one's lines the same way.
 */
export async function bookSpendItems(
  ctx: OperationContext,
  input: { item_ids: string[]; expected_raw_sha256?: Record<string, string>; expected_lines_sha256?: Record<string, string> },
  options: BookSpendOptions = {},
): Promise<OperationOutcome<BookSpendItemsResult>> {
  // Postgres compares uuids case-blind and answers in lowercase; an object
  // key does not, so ids and pin keys are read in lowercase: an unchanged
  // expense named in capitals is no "changed" one.
  const pinned = input.expected_raw_sha256
    ? Object.fromEntries(Object.entries(input.expected_raw_sha256).map(([id, sha]) => [id.toLowerCase(), sha]))
    : undefined
  const pinnedLines = input.expected_lines_sha256
    ? Object.fromEntries(Object.entries(input.expected_lines_sha256).map(([id, sha]) => [id.toLowerCase(), sha]))
    : undefined
  const ids = [...new Set(input.item_ids.map((id) => id.toLowerCase()))].slice(0, SPEND_BOOK_BATCH_MAX)
  const { data, error } = await ctx.supabase
    .from('spend_items')
    .select('id, status, reasons, amount, journal_entry_id')
    .eq('company_id', ctx.companyId)
    .in('id', ids)
  // A failed read is not "none ready": the person would be told every expense waits for a look.
  if (error) {
    ctx.log.error('spend batch lookup failed', error, { count: ids.length })
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  const rows = (data ?? []) as Array<{ id: string; status: string; reasons: SpendReason[] | null; amount: number | string; journal_entry_id: string | null }>
  const ready = rows.filter(
    (row) =>
      !row.journal_entry_id &&
      (row.status === 'ready' || (row.status === 'review' && options.personbilVatAsWarning === true && asksOnlyPersonbilVat(row.reasons ?? []))),
  )
  const skipped = ids.filter((id) => !ready.some((row) => row.id === id))
  // An expense the approver was not shown never books from a pinned batch.
  const unpinned = pinned ? ready.filter((row) => pinned[row.id] === undefined) : []
  const bookable = pinned ? ready.filter((row) => pinned[row.id] !== undefined) : ready
  const single = (itemId: string): BookSpendItemInput => ({
    item_id: itemId,
    ...(pinned ? { expected_raw_sha256: pinned[itemId] } : {}),
    ...(pinnedLines?.[itemId] ? { expected_lines_sha256: pinnedLines[itemId] } : {}),
  })
  if (options.dryRun) {
    // The total is what the verifikat will post, reverse-charge lines
    // included, so an unattended ceiling prices the batch as it books. Each
    // entry names the version it previews, for the approval to pin. An
    // expense the live checks refuse now (a period locked since it arrived)
    // is named in `refused` with its code, never priced or pinned.
    const previews: Array<{ item_id: string; total_debit: number; raw_sha256: string; lines_sha256: string; warnings?: string[] }> = []
    const said: OperationWarning[] = []
    const refused: Array<{ item_id: string; code: string }> = []
    // One at most: only the year after the latest is opened.
    let opensFiscalYear: FiscalYearRange | undefined
    for (const row of bookable) {
      let preview: OperationOutcome<BookSpendItemResult>
      try {
        preview = await bookSpendItem(ctx, single(row.id), { ...options, dryRun: true })
      } catch (err) {
        // As in the live loop: one expense that cannot be read is reported, the rest are previewed.
        ctx.log.error('spend batch preview of one expense failed', err as Error, { itemId: row.id })
        refused.push({ item_id: row.id, code: 'SPEND_ITEM_BOOKING_FAILED' })
        continue
      }
      if (preview.ok && preview.dryRun) {
        const entry = preview.preview.journal_entry as { total_debit?: number; opens_fiscal_year?: FiscalYearRange } | undefined
        opensFiscalYear ??= entry?.opens_fiscal_year
        const warnings = previewWarnings(preview.preview)
        previews.push({
          item_id: row.id,
          total_debit: entry?.total_debit ?? 0,
          raw_sha256: String(preview.preview.raw_sha256),
          lines_sha256: String(preview.preview.lines_sha256),
          ...(warnings.length > 0 ? { warnings: warnings.map((warning) => warning.code) } : {}),
        })
        said.push(...warnings)
      } else if (!preview.ok) {
        refused.push({ item_id: row.id, code: preview.code })
      }
    }
    const totalDebit = roundOre(sumOre(previews.map((p) => p.total_debit)))
    return {
      ok: true,
      dryRun: true,
      preview: {
        item_ids: previews.map((p) => p.item_id),
        skipped,
        refused,
        total_debit: totalDebit,
        ...(opensFiscalYear ? { opens_fiscal_year: opensFiscalYear } : {}),
        entries: previews,
        ...(said.length > 0 ? { warnings: saidOnce(said) } : {}),
      },
    }
  }
  const result: BookSpendItemsResult = {
    booked: [],
    failed: [
      ...skipped.map((id) => ({ item_id: id, code: 'SPEND_ITEM_NOT_READY' })),
      ...unpinned.map((row) => ({ item_id: row.id, code: 'SPEND_ITEM_CHANGED' })),
    ],
  }
  const warnings: OperationWarning[] = []
  for (const row of bookable) {
    let outcome: OperationOutcome<BookSpendItemResult>
    try {
      outcome = await bookSpendItem(ctx, single(row.id), options)
    } catch (err) {
      // One expense that cannot be read or booked is reported; the rest still book.
      ctx.log.error('spend batch booking of one expense failed', err as Error, { itemId: row.id })
      result.failed.push({ item_id: row.id, code: 'SPEND_ITEM_BOOKING_FAILED' })
      continue
    }
    if (outcome.ok && !outcome.dryRun) {
      // A voucher whose receipt could not be linked stays booked, and says so with its expense.
      const codes = (outcome.warnings ?? []).map((warning) => warning.code)
      result.booked.push({ item_id: row.id, ...outcome.data, ...(codes.length > 0 ? { warnings: codes } : {}) })
      warnings.push(...(outcome.warnings ?? []))
    } else if (!outcome.ok) result.failed.push({ item_id: row.id, code: outcome.code })
  }
  return { ok: true, created: result.booked.length > 0, data: result, ...(warnings.length > 0 ? { warnings: saidOnce(warnings) } : {}) }
}
