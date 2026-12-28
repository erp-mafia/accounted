/**
 * Posting a verifikat that already exists as a draft, shared by the app's
 * "Bokför" on a draft (POST /api/bookkeeping/journal-entries/[id]/commit) and
 * the operation journal-entries.post-draft (gnubok_post_draft_entry).
 *
 * The draft keeps its own series, date and lines: nothing is copied and
 * nothing on it is changed. The engine's commitEntry, through the posting
 * port, is what draws the number and posts it.
 */
import crypto from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { DASHBOARD_VOUCHER_SOURCE_TYPES } from '@/lib/api/schemas'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { validateBalance } from '@/lib/bookkeeping/engine'
import { isBookkeepingError, JournalEntryNotBalancedError } from '@/lib/bookkeeping/errors'
import {
  recordVoucherWarningsAcknowledged,
  runVoucherWarningsGuard,
  type VoucherWarningsGuardResult,
} from '@/lib/bookkeeping/voucher-warnings-guard'
import { paymentUnderlagOnInvoices } from '@/lib/invoices/voucher-open-invoice-warning'
import type { Logger } from '@/lib/logger'
import { postingPort } from '@/lib/posting/port'
import { linkOpenBankRowsToVoucher, type VoucherBankLinkResult } from '@/lib/reconciliation/voucher-bank-link'
import {
  releaseSkattekontoRowsTheDraftNoLongerBooks,
  type ReleasedSkattekontoRows,
} from '@/lib/skatteverket/skattekonto-draft-release'
import { previewVoucherVatDeclaration } from '@/lib/vat/voucher-vat-impact'
import type { JournalEntry, JournalEntryLine } from '@/types'
import { canonicalJson } from './preview-token'
import type { OperationContext, OperationOutcome } from './types'

// ---------------------------------------------------------------------------
// The posting itself, one sequence for both doors
// ---------------------------------------------------------------------------

/** What the posting reads of a draft. */
export interface DraftVoucher {
  entry_date: string
  description: string | null
  source_type: string
  lines: Array<Pick<JournalEntryLine, 'account_number' | 'debit_amount' | 'credit_amount'>> | null
}

/** A draft somebody typed (the voucher form's "spara som utkast", an agent's or an API draft), as opposed to one a flow generated. */
function isTypedDraft(draft: DraftVoucher): boolean {
  return (DASHBOARD_VOUCHER_SOURCE_TYPES as readonly string[]).includes(draft.source_type)
}

/**
 * The booking-time warnings on a typed draft, as on a direct posting; null
 * for a draft another flow generated, which keeps its own checks.
 */
async function draftWarningsGuard(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
  draft: DraftVoucher,
  acknowledged: readonly string[] | undefined,
  log: Logger,
): Promise<VoucherWarningsGuardResult | null> {
  if (!isTypedDraft(draft)) return null
  return runVoucherWarningsGuard(
    supabase,
    companyId,
    { entry_date: draft.entry_date, description: draft.description ?? '', lines: draft.lines ?? [] },
    log,
    { acknowledged, excludeJournalEntryId: entryId },
  )
}

type GuardRefusal = Extract<VoucherWarningsGuardResult, { ok: false }>

export type PostDraftResult =
  | GuardRefusal
  | {
      ok: true
      entry: JournalEntry
      bankLink: VoucherBankLinkResult | null
      /** Skattekonto rows the draft no longer booked, released to Att bokföra before it was posted. */
      skattekontoRowsReleased: ReleasedSkattekontoRows | null
    }

/**
 * Post the draft: the warnings, the commit, the record of the warnings the
 * person confirmed, and the open bank rows the verifikat books. `draft` null
 * is a draft the caller could not read: the engine answers it.
 */
export async function postDraftVoucher(params: {
  supabase: SupabaseClient
  companyId: string
  userId: string
  log: Logger
  entryId: string
  draft: DraftVoucher | null
  acknowledged?: readonly string[]
  /** How it was committed; left out, the actor's own (defaultCommitMethod). */
  commitMethod?: string
  /** The door the behandlingshistorik names when warnings were confirmed. */
  door: string
}): Promise<PostDraftResult> {
  const { supabase, companyId, userId, log, entryId, draft, acknowledged, commitMethod, door } = params

  const guard = draft ? await draftWarningsGuard(supabase, companyId, entryId, draft, acknowledged, log) : null
  if (guard && !guard.ok) return guard

  // A draft edited until it no longer books the skattekonto rows linked to
  // it lets them go first (lib/skatteverket/skattekonto-draft-release.ts):
  // posted with the link, the rows read as booked while the ledger never
  // moved, and the row could never be booked again.
  const skattekontoRowsReleased = await releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, companyId, entryId)
  if (skattekontoRowsReleased) {
    log.info('skattekonto rows released from an edited draft before posting', {
      entryId,
      rows: skattekontoRowsReleased.skattekonto_transaction_ids.length,
    })
  }

  // Posting port (step 2i): a draft made through the port carries its
  // event link already, so the commit records nothing in any mode.
  const entry = await postingPort.commitJournalEntry({
    supabase,
    companyId,
    userId,
    entryId,
    ...(commitMethod ? { commitMethod } : {}),
  })
  if (guard?.ok && guard.acknowledged.length > 0) {
    await recordVoucherWarningsAcknowledged({
      companyId,
      userId,
      journalEntryId: entryId,
      warnings: guard.acknowledged,
      door,
      log,
    })
  }

  // A posted typed verifikat meets the open bank row it books
  // (lib/reconciliation/voucher-bank-link.ts). So does a skattekonto
  // event's draft (its "Öppna som utkast"), for suggestions only: an
  // inbetalning books the bank account on Skatteverket's date, not the
  // bank's, and no flow of its own meets that row.
  const skattekonto = draft?.source_type === 'tax_account'
  const bankLink =
    draft && (isTypedDraft(draft) || skattekonto)
      ? await linkOpenBankRowsToVoucher(
          supabase,
          companyId,
          userId,
          {
            journalEntryId: entryId,
            entryDate: draft.entry_date,
            lines: draft.lines ?? [],
            ...(skattekonto ? { suggestOnly: true } : {}),
          },
          log,
        )
      : null
  return { ok: true, entry, bankLink, skattekontoRowsReleased }
}

// ---------------------------------------------------------------------------
// The operation: journal-entries.post-draft
// ---------------------------------------------------------------------------

interface StoredDraft {
  id: string
  status: string
  entry_date: string
  description: string | null
  voucher_series: string
  fiscal_period_id: string
  source_type: string
  notes: string | null
  lines: Array<
    Pick<
      JournalEntryLine,
      | 'account_number'
      | 'debit_amount'
      | 'credit_amount'
      | 'line_description'
      | 'currency'
      | 'amount_in_currency'
      | 'exchange_rate'
      | 'dimensions'
      | 'sort_order'
    >
  >
}

type Failure = Extract<OperationOutcome<never>, { ok: false }>

function draftBalance(draft: StoredDraft) {
  return validateBalance(
    draft.lines.map(({ account_number, debit_amount, credit_amount }) => ({ account_number, debit_amount, credit_amount })),
  )
}

/**
 * What the approver saw of the draft, as one value: the date, the series, the
 * text and every line. A draft can be edited while its proposal waits, and
 * the approval must post what was shown or refuse.
 */
function draftFingerprint(draft: StoredDraft): string {
  const shown = {
    entry_date: draft.entry_date,
    voucher_series: draft.voucher_series,
    description: draft.description,
    lines: draft.lines.map((line) => ({
      account_number: line.account_number,
      debit_amount: Number(line.debit_amount) || 0,
      credit_amount: Number(line.credit_amount) || 0,
      line_description: line.line_description ?? null,
      currency: line.currency ?? null,
      amount_in_currency: line.amount_in_currency ?? null,
      exchange_rate: line.exchange_rate ?? null,
      dimensions: line.dimensions ?? {},
    })),
  }
  return crypto.createHash('sha256').update(canonicalJson(shown)).digest('base64url')
}

/**
 * The draft, or why it cannot be posted as it stands. Reads only. Only a
 * draft somebody typed: one a flow left behind (a depreciation, a month of a
 * periodisering, a skattekonto row) is posted by that flow, which marks the
 * row it books, or by the person who opens it in the app.
 */
async function readPostableDraft(
  ctx: OperationContext,
  entryId: string,
): Promise<{ ok: true; draft: StoredDraft } | Failure> {
  const { supabase, companyId } = ctx
  const { data, error } = await supabase
    .from('journal_entries')
    .select(
      'id, status, entry_date, description, voucher_series, fiscal_period_id, source_type, notes, lines:journal_entry_lines(account_number, debit_amount, credit_amount, line_description, currency, amount_in_currency, exchange_rate, dimensions, sort_order)',
    )
    .eq('company_id', companyId)
    .eq('id', entryId)
    .maybeSingle()
  if (error) return { ok: false, code: 'BOOKKEEPING_DATABASE_ERROR', error }
  if (!data) return { ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' }
  const stored = data as unknown as StoredDraft
  const draft = { ...stored, lines: [...(stored.lines ?? [])].sort((a, b) => a.sort_order - b.sort_order) }

  if (draft.status !== 'draft') {
    return { ok: false, code: 'CANNOT_POST_NON_DRAFT', details: { currentStatus: draft.status } }
  }
  if (!isTypedDraft(draft)) {
    return { ok: false, code: 'DRAFT_BELONGS_TO_FLOW', details: { source_type: draft.source_type } }
  }
  const balance = draftBalance(draft)
  if (!balance.valid) throw new JournalEntryNotBalancedError(balance.totalDebit, balance.totalCredit)
  // At the approval too: the lock can come after the proposal. The database
  // refuses the posting as well, without the reason.
  const lock = await checkPeriodLock(supabase, companyId, draft.entry_date)
  if (lock.reason === 'lookup_failed') return { ok: false, code: 'BOOKKEEPING_DATABASE_ERROR', returnToPending: true }
  if (lock.locked) {
    return {
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: lock.reason, fiscal_period_id: lock.fiscal_period_id, entry_date: draft.entry_date },
    }
  }
  return { ok: true, draft }
}

function guardFailure(guard: GuardRefusal): Failure {
  return { ok: false, code: guard.code, details: { ...guard.details } }
}

/** What posting the draft would do, for the approver. Reads only. */
async function previewPosting(
  ctx: OperationContext,
  draft: StoredDraft,
  acknowledged: readonly string[],
): Promise<OperationOutcome<PostedDraft>> {
  const { supabase, companyId, log } = ctx
  const guard = await draftWarningsGuard(supabase, companyId, draft.id, draft, acknowledged, log)
  if (guard && !guard.ok) return guardFailure(guard)

  // read-error-ignored: only the account names beside the lines in the approver's preview; posting checks the accounts itself
  const { data: accounts } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name')
    .eq('company_id', companyId)
    .in('account_number', [...new Set(draft.lines.map((line) => line.account_number))])
  const { data: documents, error: documentsError } = await supabase
    .from('document_attachments')
    .select('id')
    .eq('company_id', companyId)
    .eq('journal_entry_id', draft.id)
    .eq('is_current_version', true)
    .order('created_at')
    .limit(1)
  if (documentsError) return { ok: false, code: 'BOOKKEEPING_DATABASE_ERROR', error: documentsError }
  // Not of a momsredovisning: the declaration leaves it out by its source
  // type, which the preview does not take.
  const vatDeclaration =
    draft.source_type === 'manual'
      ? await previewVoucherVatDeclaration(supabase, companyId, {
          entryDate: draft.entry_date,
          lines: draft.lines,
          isOpeningBalance: false,
        })
      : null

  const names = new Map((accounts ?? []).map((a) => [a.account_number as string, a.account_name as string | null]))
  const totals = draftBalance(draft)
  const documentId = (documents?.[0]?.id as string | undefined) ?? null
  const acknowledgedWarnings = guard?.ok ? guard.acknowledged : []
  // The payment of an invoice that holds its file has its underlag there.
  const underlagOnInvoices = documentId
    ? null
    : await paymentUnderlagOnInvoices(supabase, companyId, { lines: draft.lines, warnings: acknowledgedWarnings }, log)

  return {
    ok: true,
    dryRun: true,
    preview: {
      journal_entry_id: draft.id,
      entry_date: draft.entry_date,
      description: draft.description ?? '',
      voucher_series: draft.voucher_series,
      fiscal_period_id: draft.fiscal_period_id,
      source_type: draft.source_type,
      ...(draft.notes ? { notes: draft.notes } : {}),
      // The warnings the person confirmed before this was staged, for the approver.
      ...(acknowledgedWarnings.length > 0 ? { voucher_warnings: acknowledgedWarnings } : {}),
      total_debit: totals.totalDebit,
      total_credit: totals.totalCredit,
      line_count: draft.lines.length,
      lines: draft.lines.map((line) => ({
        account_number: line.account_number,
        account_name: names.get(line.account_number) ?? null,
        debit_amount: line.debit_amount,
        credit_amount: line.credit_amount,
        line_description: line.line_description ?? null,
        currency: line.currency ?? null,
        amount_in_currency: line.amount_in_currency ?? null,
        exchange_rate: line.exchange_rate ?? null,
        dimensions: line.dimensions ?? null,
      })),
      ...(vatDeclaration ? { vat_declaration: vatDeclaration } : {}),
      document_id: documentId,
      document_attached: documentId !== null,
      ...(underlagOnInvoices ? { underlag_on_invoices: underlagOnInvoices } : {}),
      draft_fingerprint: draftFingerprint(draft),
      will: `post this draft as it stands, dated ${draft.entry_date}, with the next voucher number in series ${draft.voucher_series}`,
    },
  }
}

export interface PostDraftEntryInput {
  journal_entry_id: string
  acknowledged_warnings?: string[]
  draft_fingerprint?: string
}

export interface PostedDraft {
  journal_entry_id: string
  voucher_series: string
  voucher_number: number
  entry_date: string
  fiscal_period_id: string
  bank_rows_linked?: number
  bank_rows_suggested?: number
  /** Skattekonto rows the draft no longer booked: unlinked before posting, back in Att bokföra. */
  skattekonto_rows_released?: ReleasedSkattekontoRows
}

/** journal-entries.post-draft: a preview on a dry run, posted once the proposal is approved. */
export async function postDraftEntry(
  ctx: OperationContext,
  input: PostDraftEntryInput,
  options: { dryRun: boolean },
): Promise<OperationOutcome<PostedDraft>> {
  try {
    const read = await readPostableDraft(ctx, input.journal_entry_id)
    if (!read.ok) return read
    const { draft } = read
    // What the agent's user confirmed at staging, and what the approver
    // confirmed in the app after this approval was refused once.
    const acknowledged = [...(input.acknowledged_warnings ?? []), ...(ctx.acknowledgedWarnings ?? [])]
    if (options.dryRun) return await previewPosting(ctx, draft, acknowledged)

    // A proposal is always staged with the fingerprint (pinParams): without
    // one, or with another, what the approver saw is not what would post.
    if (input.draft_fingerprint !== draftFingerprint(draft)) {
      return { ok: false, code: 'DRAFT_CHANGED_SINCE_STAGED', details: { journal_entry_id: draft.id } }
    }
    const posted = await postDraftVoucher({
      supabase: ctx.supabase,
      companyId: ctx.companyId,
      userId: ctx.userId,
      log: ctx.log,
      entryId: draft.id,
      draft,
      acknowledged,
      door: ctx.acknowledgedWarnings?.length ? 'pending_approval' : 'mcp_post_draft',
    })
    if (!posted.ok) return guardFailure(posted)
    const { entry, bankLink, skattekontoRowsReleased } = posted
    return {
      ok: true,
      data: {
        journal_entry_id: entry.id,
        voucher_series: entry.voucher_series,
        voucher_number: entry.voucher_number,
        entry_date: entry.entry_date,
        fiscal_period_id: entry.fiscal_period_id,
        // Said only when it happened, so an agent does not link the same row
        // once more (gnubok_reconcile_match would answer ALREADY_LINKED).
        ...(bankLink && bankLink.linked > 0 ? { bank_rows_linked: bankLink.linked } : {}),
        ...(bankLink && bankLink.suggested > 0 ? { bank_rows_suggested: bankLink.suggested } : {}),
        ...(skattekontoRowsReleased ? { skattekonto_rows_released: skattekontoRowsReleased } : {}),
      },
    }
  } catch (err) {
    if (isBookkeepingError(err)) return { ok: false, code: (err as { code: string }).code, error: err }
    throw err
  }
}
