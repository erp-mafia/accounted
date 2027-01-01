/**
 * Journal-entry actions that were dashboard-only: the two sanctioned ways to
 * change a POSTED verifikat (inline rättelse through the audited RPCs, and a
 * date move through storno + re-post), editing a DRAFT, the internal note,
 * the "Inget underlag krävs" flag and the rättelse log.
 *
 * Nothing here writes a posted entry any other way (CLAUDE.md hard rule 1):
 * inline rättelse is correct_entry_metadata / correct_entry_lines_inline
 * (open, unlocked periods only, immutable who/when log), the date move is
 * recordateEntry (storno-service), and a draft edit is the engine's
 * updateDraftEntry, which refuses anything that is not a draft.
 *
 * Rules live in lib/core/bookkeeping/journal-entry-corrections.ts,
 * lib/core/bookkeeping/journal-entry-edits.ts and
 * lib/bookkeeping/no-doc-required.ts, shared with the dashboard routes under
 * app/api/bookkeeping/journal-entries/[id]/ and
 * app/api/bookkeeping/no-doc-required/batch.
 *
 * MCP: the three corrections, the batch flag, posting a draft, the draft
 * cancel and the note (gnubok_set_voucher_note) stage; gnubok_correct_entry
 * stays the storno tool.
 */
import { deepChainNote, joinNotes } from '@/lib/pending-operations/skipped-warning-notes'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { z } from 'zod'
import { AcknowledgedWarningsSchema, CreateJournalEntrySchema, InlineRattelseLineSchema } from '@/lib/api/schemas'
import { isoDateSchema } from '@/lib/invariants/zod'
import { linkPaymentToInvoiceStep, type PaymentUnderlagOnInvoices } from '@/lib/invoices/voucher-open-invoice-warning'
import { linkBasisColumns } from '@/lib/links/stamp'
import {
  correctJournalEntryMetadata,
  getJournalEntryRattelseLog,
  rattelseMovedDate,
  redateJournalEntry,
  strikeJournalEntryLines,
} from '@/lib/core/bookkeeping/journal-entry-corrections'
import {
  cancelDraftJournalEntry,
  setJournalEntryNote,
  updateDraftJournalEntry,
} from '@/lib/core/bookkeeping/journal-entry-edits'
import {
  NO_DOC_BATCH_MAX,
  batchSetNoDocumentRequired,
  clearNoDocumentRequired,
  filterSetNoDocumentRequired,
  setNoDocumentRequired,
} from '@/lib/bookkeeping/no-doc-required'
import { linkOpenBankRowsToCorrectedVoucher } from '@/lib/reconciliation/voucher-bank-link'
import type { JournalEntry } from '@/types'
import { postDraftEntry } from './draft-posting'
import { defineOperation } from './types'
import { datedAheadNote, previewWarningsNote } from './preview-warnings-note'
import { stagedTitle, mapTitleText } from '@/lib/pending-operations/staged-title'
import { setEuSaleBuyer } from '@/lib/reports/eu-sale-buyer'

const META_EXAMPLE = { request_id: 'req_…', api_version: '2026-05-12' }

const JOURNAL_ENTRY_ID = z
  .string()
  .uuid()
  .describe('The verifikat id, from GET /journal-entries or gnubok_query_journal.')

const INLINE_ENVELOPE_PITFALL =
  'Inline rättelse is only for an open, unlocked period after the company lock date: otherwise 409 JOURNAL_RATTELSE_PERIOD_LOCKED, and storno (POST /journal-entries/{id}/correct) is the only lawful path (BFL 5 kap 5 §).'

// ---------------------------------------------------------------------------
// journal-entries.correct-metadata
// ---------------------------------------------------------------------------

export const journalEntriesCorrectMetadata = defineOperation({
  id: 'journal-entries.correct-metadata',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Correct the description and/or date of a posted verifikat inside the same verifikat (inline rättelse).',
    description:
      'Metadata rättelse (BFL 5 kap 5 § and 9 §): changes the verifikationstext and/or moves the entry date WITHIN its own fiscal period, without a rättelseverifikation. The correct_entry_metadata RPC writes the old and new values with who and when to the immutable rättelse log (GET /journal-entries/{id}/rattelse-log) before it changes anything. Amounts and accounts are never touched here. Idempotent. Dry-runnable: the dry run checks every rule and shows old and new values without writing.',
    useWhen:
      'A posted verifikat in an open, unlocked period has a wrong or unclear description, or a date that is wrong but inside the same fiscal year.',
    doNotUseFor:
      'Moving the entry to another fiscal year (POST /journal-entries/{id}/redate), wrong amounts or accounts (POST /journal-entries/{id}/strike-lines, or /correct once the period is locked), drafts (PATCH /journal-entries/{id}).',
    pitfalls: [
      INLINE_ENVELOPE_PITFALL,
      'A new date outside the entry\'s own fiscal period answers 409 JOURNAL_RATTELSE_REFUSED: use /redate for a cross-period move.',
      'Storno entries are never corrected; opening-balance, year-end and VAT-settlement entries keep their date (409 JOURNAL_RATTELSE_REFUSED).',
      'Values equal to the current ones succeed with changed=false and write no log row.',
      "A new date on a booked payroll run's entry returns 409 SALARY_RUN_CORRECTION_OWN_FLOW (error.details.salaryRunId): correct the run through its own correction (error.recovery_hint). Its description alone is still corrected here, and the date once another entry of the run lies in a locked or closed period, or on or before the company lock date.",
    ],
    example: {
      request: { description: 'Hyra lokal september 2026' },
      response: {
        data: {
          changed: true,
          log_id: '5c1e…',
          old_description: 'Hyra',
          new_description: 'Hyra lokal september 2026',
          old_entry_date: '2026-09-01',
          new_entry_date: '2026-09-01',
        },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z
    .object({
      journal_entry_id: JOURNAL_ENTRY_ID,
      description: z
        .string()
        .trim()
        .min(1, 'Beskrivningen kan inte vara tom')
        .max(500)
        .optional()
        .describe('New verifikationstext, at most 500 characters.'),
      entry_date: isoDateSchema.optional().describe('New entry date (YYYY-MM-DD), inside the same fiscal period.'),
    })
    .refine((body) => body.description !== undefined || body.entry_date !== undefined, {
      message: 'Minst ett fält måste anges',
    }),
  output: z.object({
    changed: z.boolean(),
    log_id: z.string().uuid().nullable(),
    old_description: z.string().optional(),
    new_description: z.string().optional(),
    old_entry_date: z.string().optional(),
    new_entry_date: z.string().optional(),
  }),
  errorCodes: [
    'JOURNAL_ENTRY_NOT_FOUND',
    'CANNOT_CORRECT_NON_POSTED',
    'SALARY_RUN_CORRECTION_OWN_FLOW',
    'JOURNAL_RATTELSE_K3_TRANSITION_DATE',
    'JOURNAL_RATTELSE_REFUSED',
    'JOURNAL_RATTELSE_PERIOD_LOCKED',
    'JOURNAL_RATTELSE_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/journal-entries/:id/correct-metadata',
    pathParams: { id: 'journal_entry_id' },
  },
  mcp: {
    name: 'gnubok_correct_entry_metadata',
    title: 'Correct Voucher Text or Date (Inline Rättelse)',
    description:
      'Stage an inline rättelse of a posted verifikat\'s description and/or date within the same fiscal period, logged with who and when (BFL 5 kap 5 §). Open, unlocked periods only; amounts are untouched. For another year use gnubok_redate_entry.',
    keywords: ['rättelse', 'rätta verifikationstext', 'ändra datum verifikat', 'ändra beskrivning', 'verifikationstext'],
    stage: {
      pendingType: 'correct_entry_metadata',
      title: () => stagedTitle('correct_entry_metadata')`Rättelse av verifikattext/datum`,
      // A date moved after today: the approver reads the warning the dashboard asks.
      extras: (_input, p) => datedAheadNote(p.new_entry_date, p.old_entry_date),
    },
  },
  run: async (ctx, { journal_entry_id, description, entry_date }, { dryRun }) => {
    const outcome = await correctJournalEntryMetadata(ctx, journal_entry_id, { description, entry_date }, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    const d = outcome.data
    // A date moved onto a bank row's: the verifikat meets the open row it now
    // books (lib/reconciliation/voucher-bank-link.ts).
    if (rattelseMovedDate(d)) {
      await linkOpenBankRowsToCorrectedVoucher(ctx.supabase, ctx.companyId, ctx.userId, journal_entry_id, ctx.log)
    }
    return {
      ...outcome,
      data: {
        changed: d.changed === true,
        log_id: (d.log_id as string | null) ?? null,
        ...(d.old_description !== undefined ? { old_description: String(d.old_description) } : {}),
        ...(d.new_description !== undefined ? { new_description: String(d.new_description) } : {}),
        ...(d.old_entry_date !== undefined ? { old_entry_date: String(d.old_entry_date) } : {}),
        ...(d.new_entry_date !== undefined ? { new_entry_date: String(d.new_entry_date) } : {}),
      },
    }
  },
})

// ---------------------------------------------------------------------------
// journal-entries.strike-lines
// ---------------------------------------------------------------------------

export const journalEntriesStrikeLines = defineOperation({
  id: 'journal-entries.strike-lines',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Strike lines of a posted verifikat and add replacement lines inside the same verifikat (inline rättelse).',
    description:
      'Line rättelse (BFL 5 kap 5 §): removes the listed lines from a posted verifikat and adds replacement lines in the same verifikat, without a rättelseverifikation and without a new voucher number. The correct_entry_lines_inline RPC enforces the envelope (posted, open and unlocked period, after the company lock date, at least two lines left, balanced to the öre) and snapshots the struck originals with who and when to the immutable rättelse log, so the original stays readable. Amounts are kronor; a replacement line in a foreign currency also carries its currency, amount_in_currency and exchange_rate. Standard BAS accounts missing from the chart are added first. Idempotent. Dry-runnable: the dry run shows the struck, added and resulting lines and writes nothing.',
    useWhen:
      'A posted verifikat in an open, unlocked period was booked on the wrong account or with a wrong amount split, e.g. 5410 that should have been 5420, or a line\'s kronor are right but its currency, amount in the currency or rate is missing or wrong, and the user wants it fixed inside the verifikat the way Fortnox "ändra verifikat" does.',
    doNotUseFor:
      'Locked or closed periods (storno: POST /journal-entries/{id}/correct), lines with a linked underlag, storno/year-end/VAT-settlement entries, drafts (PATCH /journal-entries/{id}), or cancelling a whole verifikat (/reverse).',
    pitfalls: [
      INLINE_ENVELOPE_PITFALL,
      'The resulting verifikat must balance (sum debit = sum credit > 0): 400 JOURNAL_ENTRY_NOT_BALANCED otherwise. Amounts are SEK with at most two decimals; account numbers are 4-digit strings.',
      'strike_line_ids must be ids of this verifikat\'s lines (GET /journal-entries/{id}); a line with a linked underlag cannot be struck (409 JOURNAL_RATTELSE_REFUSED).',
      'A line in a foreign currency needs currency (three letters), amount_in_currency and exchange_rate, both above zero; a line with no currency, or SEK, is kronor and stores neither. Striking a foreign-currency line needs currency on every added line (its code, or SEK to put it in kronor): 409 JOURNAL_RATTELSE_REFUSED otherwise.',
      'A verifikat linked to a bank transaction may only change its bank-account net to the linked bank amount; linked customer/supplier payments keep their 15xx/24xx net. The dry run refuses anything else as the commit does (409 JOURNAL_RATTELSE_REFUSED): correct it with a storno instead (POST /journal-entries/{id}/correct).',
      'Striking and re-adding identical lines, currency facts included, answers 400 MEANINGLESS_CORRECTION.',
      "A booked payroll run's entry returns 409 SALARY_RUN_CORRECTION_OWN_FLOW (error.details.salaryRunId): correct the run through its own correction (error.recovery_hint). Refused only while that correction can act: once another entry of the run lies in a locked or closed period, or on or before the company lock date, the lines are struck here.",
      'A verifikat left deducting more than half the VAT on leasing or hiring a personbil (5615, 5820; ML 13 kap. 22 §), or taking back more than half on a refund of one, is still corrected, and the answer (and the dry run) carries meta.warnings PERSONBIL_VAT_ABOVE_HALF: show the user its text, which says when the full VAT is right.',
    ],
    example: {
      request: {
        strike_line_ids: ['4b1f…'],
        lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0, line_description: 'Programvara' }],
      },
      response: {
        data: { log_id: '5c1e…', struck_count: 1, added_count: 1, total_debit: 625, total_credit: 625 },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z
    .object({
      journal_entry_id: JOURNAL_ENTRY_ID,
      strike_line_ids: z
        .array(z.string().uuid())
        .max(200)
        .default([])
        .describe('Ids of the verifikat\'s lines to strike (journal_entry_lines.id).'),
      lines: z
        .array(InlineRattelseLineSchema)
        .max(100)
        .default([])
        .describe(
          'Replacement lines in kronor: account_number as a 4-digit string, one non-zero side per line; a foreign-currency line adds currency, amount_in_currency and exchange_rate.',
        ),
    })
    .refine((body) => body.strike_line_ids.length > 0 || body.lines.length > 0, {
      message: 'Rättelsen måste stryka eller lägga till minst en rad',
    }),
  output: z.object({
    log_id: z.string().uuid(),
    struck_count: z.number().int(),
    added_count: z.number().int(),
    total_debit: z.number(),
    total_credit: z.number(),
  }),
  errorCodes: [
    'JOURNAL_ENTRY_NOT_FOUND',
    'CANNOT_CORRECT_NON_POSTED',
    'JOURNAL_ENTRY_NOT_BALANCED',
    'ACCOUNTS_NOT_IN_CHART',
    'MEANINGLESS_CORRECTION',
    'IMPORT_VAT_WITHOUT_BASE',
    'SALARY_RUN_CORRECTION_OWN_FLOW',
    'JOURNAL_RATTELSE_K3_TRANSITION_LINES',
    'JOURNAL_RATTELSE_REFUSED',
    'JOURNAL_RATTELSE_PERIOD_LOCKED',
    'JOURNAL_RATTELSE_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/journal-entries/:id/strike-lines',
    pathParams: { id: 'journal_entry_id' },
  },
  mcp: {
    name: 'gnubok_correct_entry_lines',
    title: 'Correct Voucher Lines (Inline Rättelse)',
    description:
      'Stage an inline rättelse: strike lines of a posted verifikat and add balanced replacement lines in the same verifikat, originals kept in the rättelse log (BFL 5 kap 5 §). Open, unlocked periods; kronor amounts, a foreign line adds its currency facts. Locked: gnubok_correct_entry.',
    keywords: ['rättelse', 'stryk rad', 'ändra verifikat', 'fel konto', 'rätta konto', 'radrättelse'],
    stage: { pendingType: 'correct_entry_lines_inline', title: () => stagedTitle('correct_entry_lines_inline')`Rättelse av rader i verifikat`, extras: (_input, preview) => previewWarningsNote(preview) },
  },
  run: async (ctx, { journal_entry_id, strike_line_ids, lines }, { dryRun }) => {
    const outcome = await strikeJournalEntryLines(
      ctx,
      journal_entry_id,
      {
        strike_line_ids,
        lines: lines.map((l) => ({
          account_number: l.account_number,
          debit_amount: l.debit_amount,
          credit_amount: l.credit_amount,
          ...(l.line_description !== undefined ? { line_description: l.line_description } : {}),
          ...(l.dimensions !== undefined ? { dimensions: l.dimensions } : {}),
          ...(l.currency !== undefined ? { currency: l.currency } : {}),
          ...(l.amount_in_currency !== undefined ? { amount_in_currency: l.amount_in_currency } : {}),
          ...(l.exchange_rate !== undefined ? { exchange_rate: l.exchange_rate } : {}),
        })),
      },
      { dryRun },
    )
    if (!outcome.ok || outcome.dryRun) return outcome
    // The verifikat as the rättelse left it meets an open bank row it books,
    // as a posting does: a line added on a bank account books one from now on
    // (lib/reconciliation/voucher-bank-link.ts).
    await linkOpenBankRowsToCorrectedVoucher(ctx.supabase, ctx.companyId, ctx.userId, journal_entry_id, ctx.log)
    const d = outcome.data
    return {
      ...outcome,
      data: {
        log_id: String(d.log_id),
        struck_count: Number(d.struck_count) || 0,
        added_count: Number(d.added_count) || 0,
        total_debit: Number(d.total_debit) || 0,
        total_credit: Number(d.total_credit) || 0,
      },
    }
  },
})

// ---------------------------------------------------------------------------
// journal-entries.redate
// ---------------------------------------------------------------------------

export const journalEntriesRedate = defineOperation({
  id: 'journal-entries.redate',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Move a posted verifikat to another date, and thereby another period, by storno and re-post.',
    description:
      'Fixes a verifikat booked on the wrong date or year (e.g. 2026-07-03 that should be 2025-07-03). A posted verifikat is immutable, so this is the dashboard\'s "Flytta till annat datum": a storno of the original is posted on the original date (netting it to zero there) and an identical copy is posted on new_entry_date in the period that covers it, the original is marked reversed, and underlag and bank links follow the copy. The chain original, storno, copy stays linked (BFL 5 kap 5 §). Two voucher numbers are used. Idempotent. Dry-runnable: the dry run shows both verifikat with their lines and posts nothing.',
    useWhen:
      'A posted verifikat has the right lines but the wrong date in another fiscal period or year, or the period of its date is past an inline rättelse.',
    doNotUseFor:
      'A date inside the same open period (POST /journal-entries/{id}/correct-metadata keeps one verifikat), wrong lines (/correct), drafts (PATCH /journal-entries/{id}).',
    pitfalls: [
      'The target date must fall in an existing, open, unlocked period: 409 TARGET_PERIOD_CLOSED or TARGET_PERIOD_LOCKED, or 400 NO_OPEN_PERIOD_FOR_DATE (periods are never created here).',
      'The storno lands on the ORIGINAL date: a locked original period answers 400 PERIOD_LOCKED.',
      'The same date answers 400 MEANINGLESS_CORRECTION (details.reason no_date_change).',
      'A chain three or more corrections deep answers 409 CORRECTION_CHAIN_TOO_DEEP; pass allow_deep_chain=true only when another layer is intended.',
      'The entry a booked K3 transition was posted with answers 409 K3_TRANSITION_CORRECTION_OWN_FLOW (error.details.journal_entry_id): the storno would open the transition again and the copy book its adjustment beside it. Reverse it (POST /journal-entries/{id}/reverse) and post the transition again (error.recovery_hint).',
      'The currency revaluation of the year, while its date is open, answers 409 CURRENCY_REVALUATION_CORRECTION_OWN_FLOW (error.details.journal_entry_id): the copy would not count as the revaluation of the year, and the year-end close would revalue the year once more. Reverse it instead (error.recovery_hint).',
    ],
    example: {
      request: { new_entry_date: '2025-07-03' },
      response: {
        data: {
          original_id: '0e9c…',
          reversal_id: '4d2a…',
          corrected_id: '7b3a…',
          voucher_series: 'A',
          reversal_voucher_number: 144,
          corrected_voucher_number: 88,
          new_entry_date: '2025-07-03',
        },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({
    journal_entry_id: JOURNAL_ENTRY_ID,
    new_entry_date: isoDateSchema.describe('The correct entry date (YYYY-MM-DD).'),
    allow_deep_chain: z
      .boolean()
      .optional()
      .describe('Override the correction-chain depth guard (3+ levels). True only when another layer is intended.'),
  }),
  output: z.object({
    original_id: z.string().uuid(),
    reversal_id: z.string().uuid(),
    corrected_id: z.string().uuid(),
    voucher_series: z.string(),
    reversal_voucher_number: z.number().int(),
    corrected_voucher_number: z.number().int(),
    new_entry_date: z.string(),
  }),
  errorCodes: [
    'JOURNAL_ENTRY_NOT_FOUND',
    'CANNOT_CORRECT_NON_POSTED',
    'MEANINGLESS_CORRECTION',
    'TARGET_PERIOD_CLOSED',
    'TARGET_PERIOD_LOCKED',
    'NO_OPEN_PERIOD_FOR_DATE',
    'PERIOD_LOCKED',
    'CORRECTION_CHAIN_TOO_DEEP',
    'K3_TRANSITION_CORRECTION_OWN_FLOW',
    'CURRENCY_REVALUATION_CORRECTION_OWN_FLOW',
    'ACCOUNTS_NOT_IN_CHART',
    'ENTRY_ALREADY_REVERSED',
    'VOUCHER_POSTED_THEN_FAILED',
    'BOOKKEEPING_DATABASE_ERROR',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/journal-entries/:id/redate',
    pathParams: { id: 'journal_entry_id' },
  },
  mcp: {
    name: 'gnubok_redate_entry',
    title: 'Move Voucher to Another Date (Storno and Re-post)',
    description:
      'Stage moving a posted verifikat to another date or year: storno on the original date plus an identical copy on the new date, chain linked (BFL 5 kap 5 §). Preview shows both. Same-period date fix: gnubok_correct_entry_metadata.',
    keywords: ['flytta verifikat', 'fel datum', 'fel år', 'byt period', 'ändra datum', 'omdatera'],
    stage: {
      pendingType: 'redate_entry',
      title: (input) => stagedTitle('redate_entry')`Flytta verifikat till ${String(input.new_entry_date ?? '')}`,
      // A date after today: the approver reads the warning the dashboard asks.
      // A chain the guard stops at, gone past with allow_deep_chain: said too.
      extras: (_input, p) => joinNotes(deepChainNote({ depth: Number(p.chain_depth) }), datedAheadNote(p.new_entry_date, p.old_entry_date)),
    },
  },
  run: async (ctx, { journal_entry_id, new_entry_date, allow_deep_chain }, { dryRun }) => {
    // The posting port's events, while POSTING_EVENTS is on: the caller moved
    // the verifikat (client_asserted on a key, agent_proposed_user_approved
    // when an approval commits the staged redate_entry).
    const outcome = await redateJournalEntry(ctx, journal_entry_id, { new_entry_date, allow_deep_chain }, {
      dryRun,
      posting: () => ({ linkBasis: linkBasisColumns('user_created') }),
    })
    if (!outcome.ok || outcome.dryRun) return outcome
    const { reversal, corrected } = outcome.data
    // The verifikat posted on its new date meets an open bank row it books
    // (lib/reconciliation/voucher-bank-link.ts).
    await linkOpenBankRowsToCorrectedVoucher(ctx.supabase, ctx.companyId, ctx.userId, corrected.id, ctx.log)
    return {
      ...outcome,
      data: {
        original_id: journal_entry_id,
        reversal_id: reversal.id,
        corrected_id: corrected.id,
        voucher_series: corrected.voucher_series,
        reversal_voucher_number: reversal.voucher_number,
        corrected_voucher_number: corrected.voucher_number,
        new_entry_date: corrected.entry_date,
      },
    }
  },
})

// ---------------------------------------------------------------------------
// journal-entries.update-draft (v1 only)
// ---------------------------------------------------------------------------

const DraftEntryOut = z.object({
  id: z.string().uuid(),
  status: z.string(),
  fiscal_period_id: z.string().uuid(),
  entry_date: z.string(),
  description: z.string(),
  voucher_series: z.string(),
  voucher_number: z.number().int(),
  notes: z.string().nullable(),
  lines: z.array(
    z.object({
      account_number: z.string(),
      debit_amount: z.number(),
      credit_amount: z.number(),
      line_description: z.string().nullable(),
      // The stored bag, account dimension rules applied: the edit accepts
      // lines[].dimensions, so the answer must show what was kept.
      dimensions: z
        .record(z.string(), z.string())
        .describe('SIE dimension tags, {"<dim_no>": "<code>"}: "1" kostnadsställe, "6" projekt, 20+ custom. {} when untagged.'),
    }),
  ),
})

type DraftLineRow = {
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  line_description: string | null
  dimensions?: Record<string, string> | null
}

function toDraftOut(entry: JournalEntry): z.infer<typeof DraftEntryOut> {
  const lines = ((entry as unknown as { lines?: DraftLineRow[] }).lines ?? []).map((l) => ({
    account_number: l.account_number,
    debit_amount: Number(l.debit_amount) || 0,
    credit_amount: Number(l.credit_amount) || 0,
    line_description: l.line_description ?? null,
    dimensions: l.dimensions ?? {},
  }))
  return {
    id: entry.id,
    status: entry.status,
    fiscal_period_id: entry.fiscal_period_id,
    entry_date: entry.entry_date,
    description: entry.description,
    voucher_series: entry.voucher_series,
    voucher_number: entry.voucher_number,
    notes: entry.notes ?? null,
    lines,
  }
}

// Rebuilt from the shape rather than .omit(): source_type, source_id and
// bank_booking_context are fixed at creation and preserved by the engine.
const { fiscal_period_id, entry_date, description, voucher_series, notes, lines } = CreateJournalEntrySchema.shape

export const journalEntriesUpdateDraft = defineOperation({
  id: 'journal-entries.update-draft',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Replace the header and lines of a DRAFT journal entry.',
    description:
      'Edits a draft verifikat in place (fiscal_period_id, entry_date, description, voucher_series, notes and the full line set, which is replaced). Only drafts: a posted entry is refused with 409 CANNOT_EDIT_NON_DRAFT and is corrected with storno or inline rättelse instead. The draft keeps its source_type and source_id and still has no voucher number: POST /journal-entries/{id}/commit posts it. Idempotent. Dry-runnable: the dry run validates balance, period, lock and accounts and writes nothing.',
    useWhen: 'A draft created with POST /journal-entries (or in the dashboard) needs different lines, date or text before it is committed.',
    doNotUseFor: 'Posted verifikat (use /correct, /strike-lines, /correct-metadata or /redate), or only the note (PATCH /journal-entries/{id}/notes).',
    pitfalls: [
      'Send the COMPLETE line set: lines are replaced, not merged.',
      'Lines must balance (sum debit = sum credit > 0): 400 JOURNAL_ENTRY_NOT_BALANCED.',
      'entry_date must fall inside fiscal_period_id: 400 ENTRY_DATE_OUTSIDE_FISCAL_PERIOD; a locked period answers 400 PERIOD_LOCKED.',
      'A standard BAS account missing from the chart is added at commit time of this edit; a deactivated or unknown account fails with ACCOUNTS_NOT_IN_CHART.',
    ],
    example: {
      request: {
        fiscal_period_id: 'a8f1…',
        entry_date: '2026-05-12',
        description: 'Bankavgift maj 2026',
        lines: [
          { account_number: '6570', debit_amount: 60, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 60 },
        ],
      },
      response: {
        data: {
          id: '0e9c…',
          status: 'draft',
          fiscal_period_id: 'a8f1…',
          entry_date: '2026-05-12',
          description: 'Bankavgift maj 2026',
          voucher_series: 'A',
          voucher_number: 0,
          notes: null,
          lines: [
            { account_number: '6570', debit_amount: 60, credit_amount: 0, line_description: null, dimensions: {} },
            { account_number: '1930', debit_amount: 0, credit_amount: 60, line_description: null, dimensions: {} },
          ],
        },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({
    journal_entry_id: JOURNAL_ENTRY_ID,
    fiscal_period_id,
    entry_date,
    description,
    voucher_series,
    notes,
    lines,
  }),
  output: DraftEntryOut,
  errorCodes: [
    'JOURNAL_ENTRY_NOT_FOUND',
    'CANNOT_EDIT_NON_DRAFT',
    'JOURNAL_ENTRY_NOT_BALANCED',
    'FISCAL_PERIOD_NOT_FOUND',
    'ENTRY_DATE_OUTSIDE_FISCAL_PERIOD',
    'PERIOD_LOCKED',
    'ACCOUNTS_NOT_IN_CHART',
    'JOURNAL_ENTRY_UPDATE_FAILED',
  ],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/journal-entries/:id',
    pathParams: { id: 'journal_entry_id' },
  },
  run: async (ctx, { journal_entry_id, ...rest }, { dryRun }) => {
    const outcome = await updateDraftJournalEntry(
      ctx,
      journal_entry_id,
      // source_type is preserved from the stored draft by the engine; the
      // value here only satisfies the shared input type.
      { ...rest, source_type: 'manual' },
      { dryRun },
    )
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ...outcome, data: toDraftOut(outcome.data) }
  },
})

// ---------------------------------------------------------------------------
// journal-entries.post-draft (MCP; v1 POST /journal-entries/{id}/commit is the
// hand-written route that commits a draft directly)
// ---------------------------------------------------------------------------

export const journalEntriesPostDraft = defineOperation({
  id: 'journal-entries.post-draft',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Post an existing DRAFT verifikat in the series and on the date it was saved with.',
    description:
      'Posts (bokför) a draft journal entry through the same commit as Bokför in the app: the draft itself becomes the verifikat, with its own series, date, lines and underlag, and takes the next voucher number in that series. Nothing is copied. The booking-time warnings are asked as on a direct posting. The proposal holds to the draft as it was shown: a draft edited before the approval is refused with DRAFT_CHANGED_SINCE_STAGED and nothing is posted.',
    useWhen: 'The user has saved a verifikat as a draft and wants it booked as it stands.',
    doNotUseFor:
      'Changing a draft first, booking something that has no draft yet (gnubok_create_voucher), or discarding a draft (gnubok_cancel_draft_entry).',
    pitfalls: [
      'Never book the draft again with gnubok_create_voucher: that leaves the draft behind and books the event twice.',
      'Only status draft can be posted: anything else answers CANNOT_POST_NON_DRAFT with details.currentStatus.',
      'VOUCHER_NEEDS_CONFIRMATION (details.warnings): show the warnings to the person, and send again with acknowledged_warnings only if they confirm.',
      'A draft in a locked or closed period, or behind the company lock date, answers PERIOD_LOCKED: the lock is the user\'s decision, never lift it to make a posting fit.',
      'Only a draft somebody typed (source_type manual or vat_settlement). A draft another flow left behind, such as a depreciation or a month of a periodisering, answers DRAFT_BELONGS_TO_FLOW: the user books it in Accounted.',
    ],
    example: {
      request: { journal_entry_id: '0e9c…' },
      response: {
        data: { journal_entry_id: '0e9c…', voucher_series: 'B', voucher_number: 12, entry_date: '2026-05-12', fiscal_period_id: '7f21…' },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({
    journal_entry_id: JOURNAL_ENTRY_ID,
    acknowledged_warnings: AcknowledgedWarningsSchema.describe('VOUCHER_NEEDS_CONFIRMATION codes a person confirmed.'),
    draft_fingerprint: z.string().max(100).optional().describe('Pinned at staging. Leave it out.'),
  }),
  output: z.object({
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string(),
    voucher_number: z.number().int(),
    entry_date: z.string(),
    fiscal_period_id: z.string().uuid(),
    bank_rows_linked: z.number().int().optional(),
    bank_rows_suggested: z.number().int().optional(),
  }),
  errorCodes: [
    'JOURNAL_ENTRY_NOT_FOUND',
    'CANNOT_POST_NON_DRAFT',
    'JOURNAL_ENTRY_NOT_BALANCED',
    'PERIOD_LOCKED',
    'VOUCHER_NEEDS_CONFIRMATION',
    'DRAFT_BELONGS_TO_FLOW',
    'DRAFT_CHANGED_SINCE_STAGED',
    'BOOKKEEPING_DATABASE_ERROR',
  ],
  mcp: {
    name: 'gnubok_post_draft_entry',
    title: 'Post Draft Journal Entry',
    description:
      'Stage posting (bokföra) an existing DRAFT verifikat as it stands, in its own series and on its own date. Never copy a draft with gnubok_create_voucher: that books it twice. Draft ids: gnubok_query_journal status draft. HIGH risk.',
    keywords: ['utkast', 'bokför utkast', 'bokföra utkast', 'verifikatutkast', 'draft', 'post draft', 'commit draft'],
    stage: {
      pendingType: 'post_draft_entry',
      title: (_input, preview) => stagedTitle('post_draft_entry')`Bokför utkast: ${String(preview?.description ?? '')}`,
      // The approval posts the draft the approver saw, or refuses, past the
      // warnings the approver saw and no others.
      pinParams: ({ acknowledged_warnings: _sent, ...input }, preview) => ({
        ...input,
        draft_fingerprint: preview.draft_fingerprint,
        ...(Array.isArray(preview.voucher_warnings)
          ? { acknowledged_warnings: (preview.voucher_warnings as Array<{ code: string }>).map((w) => w.code) }
          : {}),
      }),
      // The fingerprint is the commit's, not something to read.
      preview: (_input, { draft_fingerprint: _pinned, ...shown }) => shown,
      extras: (_input, preview) => ({
        periodDate: typeof preview.entry_date === 'string' ? preview.entry_date : undefined,
        next: preview.underlag_on_invoices
          ? linkPaymentToInvoiceStep(preview.underlag_on_invoices as PaymentUnderlagOnInvoices)
          : {
              description: 'After approval, confirm the verifikat with gnubok_query_journal.',
              tool: 'gnubok_query_journal',
            },
        // Advisory, as on gnubok_create_voucher (the approver decides): a
        // verifikat somebody typed for a received handling needs that
        // handling as its underlag (BFL 5 kap 6 §). The payment of an
        // invoice that holds its underlag has it there.
        ...(preview.source_type === 'manual' && preview.document_attached === false && !preview.underlag_on_invoices
          ? {
              complianceNote:
                'No underlag attached (document_attached: false). For a received handling, BFL 5 kap 6§ requires the document itself to serve as the verifikation: link it to the posted verifikat with gnubok_link_document_to_voucher.',
            }
          : {}),
      }),
    },
  },
  run: (ctx, input, { dryRun }) => postDraftEntry(ctx, input, { dryRun }),
})

// ---------------------------------------------------------------------------
// journal-entries.cancel-draft (MCP; v1 DELETE /journal-entries/{id} is the
// hand-written route over the same service, which keeps its optional
// Idempotency-Key)
// ---------------------------------------------------------------------------

const CancelledDraftOut = z.object({
  id: z.string().uuid(),
  fiscal_period_id: z.string().uuid(),
  voucher_series: z.string(),
  voucher_number: z.number().int().nullable(),
  entry_date: z.string(),
  description: z.string(),
  status: z.literal('cancelled'),
  source_type: z.string(),
  source_id: z.string().nullable(),
  notes: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})

export const journalEntriesCancelDraft = defineOperation({
  id: 'journal-entries.cancel-draft',
  kind: 'write',
  scope: 'bookkeeping:write',
  // Nothing leaves the ledger: a draft is not bokförd, holds no voucher
  // number, and the row survives as cancelled.
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Cancel an uncommitted DRAFT verifikat, so it stops blocking the year-end close.',
    description:
      'Flips a draft journal entry to status cancelled through the engine. A draft holds no voucher number, so cancelling it leaves no gap in the löpande nummerordning (BFL 5 kap 7 §) and needs no gap explanation; the row and its lines stay archived as cancelled. Posted and reversed entries are refused with CANNOT_CANCEL_NON_DRAFT: storno them instead. Dry-runnable.',
    useWhen:
      'A draft will never be committed (a duplicate, an abandoned import, a draft the agent decided against), typically one gnubok_year_end_readiness lists under drafts with the DRAFT_ENTRIES blocker.',
    doNotUseFor: 'Undoing a posted verifikat (gnubok_reverse_journal_entry, storno) or editing a draft.',
    pitfalls: [
      'Only status draft can be cancelled: a posted entry answers CANNOT_CANCEL_NON_DRAFT with details.currentStatus.',
      'A draft in a locked or closed period, or behind the company lock date, answers PERIOD_LOCKED: the lock is the user\'s decision, never lift it to make a cancel fit.',
      'A draft that is already cancelled is not staged again (JOURNAL_ENTRY_ALREADY_CANCELLED): nothing is left to do.',
      'A draft that holds underlag is refused with DRAFT_HAS_DOCUMENTS (details.documents lists them): a cancelled draft\'s documents can never be moved to another verifikat. The user deletes the draft in Accounted instead (Bokföring › the verifikat › Fler alternativ › Radera utkast), which keeps the documents so they can be linked to another verifikat, or books it.',
    ],
    example: {
      request: { journal_entry_id: '0e9c…' },
      response: {
        data: { id: '0e9c…', voucher_series: 'A', voucher_number: 0, entry_date: '2026-05-12', status: 'cancelled' },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({ journal_entry_id: JOURNAL_ENTRY_ID }),
  output: CancelledDraftOut,
  errorCodes: [
    'JOURNAL_ENTRY_NOT_FOUND',
    'CANNOT_CANCEL_NON_DRAFT',
    'PERIOD_LOCKED',
    'JOURNAL_ENTRY_ALREADY_CANCELLED',
    'DRAFT_HAS_DOCUMENTS',
    'BOOKKEEPING_DATABASE_ERROR',
  ],
  mcp: {
    name: 'gnubok_cancel_draft_entry',
    title: 'Cancel Draft Journal Entry',
    description:
      'Stage cancelling a DRAFT verifikat (never posted, no voucher number) that blocks year-end as DRAFT_ENTRIES; ids from gnubok_year_end_readiness drafts. The row stays as cancelled, no number gap. Posted entries are refused: storno them.',
    keywords: ['utkast', 'makulera utkast', 'ta bort utkast', 'radera utkast', 'draft', 'delete draft', 'discard draft'],
    stage: {
      pendingType: 'cancel_draft_entry',
      title: () => stagedTitle('cancel_draft_entry')`Makulera utkast till verifikat`,
    },
  },
  run: async (ctx, { journal_entry_id }, { dryRun }) => {
    const outcome = await cancelDraftJournalEntry(ctx, journal_entry_id, { dryRun })
    // v1 answers an already cancelled draft with the entry, on a dry run too.
    // Here a dry run is the staging preview: refuse instead of staging a
    // cancel that has nothing left to do.
    if (dryRun && outcome.ok && !outcome.dryRun) {
      return { ok: false, code: 'JOURNAL_ENTRY_ALREADY_CANCELLED', details: { journal_entry_id } }
    }
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ...outcome, data: { ...outcome.data, status: 'cancelled' as const } }
  },
})

// ---------------------------------------------------------------------------
// journal-entries.set-note
// ---------------------------------------------------------------------------

/** "A142", or "utkast" for a draft that holds no voucher number yet. */
function voucherLabel(preview: Record<string, unknown>): string {
  return String(voucherTitleLabel(preview))
}

/** voucherLabel in a staged title: "utkast" in the approver's language. */
function voucherTitleLabel(preview: Record<string, unknown>) {
  return preview.voucher_number
    ? formatVoucher({
        voucher_series: preview.voucher_series as string | null | undefined,
        voucher_number: preview.voucher_number as number | null | undefined,
      })
    : stagedTitle('draft_voucher')`utkast`
}

export const journalEntriesSetNote = defineOperation({
  id: 'journal-entries.set-note',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Set, replace or clear the internal note (anteckning) on a verifikat.',
    description:
      'The note is annotation metadata beside the verifikat, not räkenskapsinformation: it may be edited on posted entries too, while every bookkeeping field stays immutable (the journal_entries trigger allows a notes-only update and nothing else). null or a blank string clears it. Idempotent. Dry-runnable.',
    useWhen: 'Recording context for a verifikat (who approved it, what an odd booking is about) or clearing an outdated note.',
    doNotUseFor: 'Changing the verifikationstext (POST /journal-entries/{id}/correct-metadata) or anything that belongs in the books.',
    pitfalls: [
      'At most 2000 characters.',
      'The whole note is replaced, not appended to.',
      'A closed or locked period is read-only, the note included: 409 JOURNAL_ENTRY_NOTE_PERIOD_LOCKED, on the dry run too.',
    ],
    example: {
      request: { notes: 'Godkänd av Anna 2026-09-12' },
      response: {
        data: { journal_entry_id: '0e9c…', voucher_series: 'A', voucher_number: 142, notes: 'Godkänd av Anna 2026-09-12' },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({
    journal_entry_id: JOURNAL_ENTRY_ID,
    notes: z.string().max(2000).nullable().describe('The new note (max 2000 characters); null or blank clears it.'),
  }),
  output: z.object({
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string().nullable(),
    voucher_number: z.number().int().nullable(),
    notes: z.string().nullable(),
  }),
  errorCodes: ['JOURNAL_ENTRY_NOT_FOUND', 'JOURNAL_ENTRY_NOTE_PERIOD_LOCKED', 'JOURNAL_ENTRY_NOTE_FAILED'],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/journal-entries/:id/notes',
    pathParams: { id: 'journal_entry_id' },
  },
  mcp: {
    name: 'gnubok_set_voucher_note',
    title: 'Set Voucher Note (Anteckning)',
    description:
      'Stage setting or clearing the internal note (anteckning) on a verifikat in an open period, posted ones too: only the note changes. Read via gnubok_query_journal (entry_notes).',
    visibility: 'default',
    keywords: ['verifikat', 'anteckning', 'notering'],
    hints: { idempotent: true },
    stage: {
      pendingType: 'set_voucher_note',
      title: (_input, preview = {}) =>
        preview.new_notes === null
          ? stagedTitle('clear_voucher_note')`Rensa anteckning på verifikat ${voucherTitleLabel(preview)}`
          : stagedTitle('set_voucher_note')`Anteckning på verifikat ${voucherTitleLabel(preview)}`,
      preview: (_input, preview) => ({
        journal_entry_id: preview.journal_entry_id,
        voucher: voucherLabel(preview),
        entry_description: preview.description,
        entry_status: preview.status,
        old_notes: preview.old_notes,
        new_notes: preview.new_notes,
      }),
      extras: (_input, preview) => ({
        periodDate: typeof preview.entry_date === 'string' ? preview.entry_date : undefined,
      }),
    },
  },
  run: (ctx, { journal_entry_id, notes: note }, { dryRun }) => setJournalEntryNote(ctx, journal_entry_id, note, { dryRun }),
})

// ---------------------------------------------------------------------------
// journal-entries.set-eu-sale-buyer
// ---------------------------------------------------------------------------

export const journalEntriesSetEuSaleBuyer = defineOperation({
  id: 'journal-entries.set-eu-sale-buyer',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: true,
  docs: {
    summary: 'Name the buyer of an EU sale booked without a customer invoice, so the periodisk sammanställning files it.',
    description:
      'The periodisk sammanställning lists EU sales per buyer VAT number (SFL 35 kap 2 §) and finds the buyer through the invoice register. A sale booked by hand, imported with SIE or migrated from another system has none, so it is reported as an UNATTRIBUTED_EU_SALE warning. This names a customer (another EU country and a VAT number on the customer card) as the buyer of that verifikat, under kontantmetoden and faktureringsmetoden alike; the sammanställning then files the sale under the customer. The buyer is stored beside the verifikat, which is not changed, on the original of its storno/rättelse chain, so a storno and its correction follow it. null removes the buyer. Idempotent. Dry-runnable.',
    useWhen: 'An UNATTRIBUTED_EU_SALE warning in the periodisk sammanställning names a verifikat, and the user says who the buyer is.',
    doNotUseFor:
      'A sale booked from a customer invoice in Accounted (the invoice\'s customer is the buyer: EU_SALE_BUYER_INVOICE_LINKED), or rebooking the sale: the amounts and the period stay the ledger\'s.',
    pitfalls: [
      'Use the journalEntryId of the UNATTRIBUTED_EU_SALE warning.',
      'The customer needs a country in the EU outside Sweden and a VAT number (EU_SALE_BUYER_CUSTOMER_NOT_EU): set them on the customer first.',
      'One buyer per sale: a sale that was several buyers\' cannot be split here.',
      'The buyer belongs to the whole rättelse chain and is stored on its original: when the dry run\'s sale_entry_date is in an earlier period whose sammanställning was filed, tell the user to file a correction for that period too.',
    ],
    example: {
      request: { customer_id: '4f1a…' },
      response: {
        data: { journal_entry_id: '0e9c…', sale_journal_entry_id: '0e9c…', customer_id: '4f1a…', customer_name: 'Beispiel GmbH' },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({
    journal_entry_id: JOURNAL_ENTRY_ID,
    customer_id: z.string().uuid().nullable().describe('The buyer: a customer in another EU country with a VAT number; null removes the buyer.'),
  }),
  output: z.object({
    journal_entry_id: z.string().uuid(),
    sale_journal_entry_id: z.string().uuid(),
    customer_id: z.string().uuid().nullable(),
    customer_name: z.string().nullable(),
  }),
  errorCodes: [
    'JOURNAL_ENTRY_NOT_FOUND',
    'CUSTOMER_NOT_FOUND',
    'EU_SALE_BUYER_NOT_POSTED',
    'EU_SALE_BUYER_INVOICE_LINKED',
    'EU_SALE_BUYER_NOT_EU_SALE',
    'EU_SALE_BUYER_CUSTOMER_NOT_EU',
    'EU_SALE_BUYER_FAILED',
  ],
  http: {
    method: 'PUT',
    path: '/api/v1/companies/:companyId/journal-entries/:id/eu-sale-buyer',
    pathParams: { id: 'journal_entry_id' },
  },
  mcp: {
    name: 'gnubok_set_eu_sale_buyer',
    title: 'Set EU Sale Buyer (Periodisk Sammanställning)',
    description:
      'Stage naming the buyer (an EU customer with a VAT number) of an EU sale booked without a customer invoice, so the periodisk sammanställning files it; null removes it. Resolves UNATTRIBUTED_EU_SALE under either accounting method. The verifikat is not changed.',
    visibility: 'search',
    keywords: ['periodisk sammanställning', 'köpare', 'eu-försäljning', 'unattributed_eu_sale', 'vat-nummer', 'buyer', 'ec sales list'],
    hints: { idempotent: true },
    stage: {
      pendingType: 'set_eu_sale_buyer',
      title: (_input, preview = {}) =>
        preview.new_customer_id === null
          ? stagedTitle('clear_eu_sale_buyer')`Ta bort köparen på verifikat ${String(preview.voucher ?? '')}`
          : stagedTitle('set_eu_sale_buyer')`Köpare ${String(preview.new_customer_name ?? '')} på verifikat ${String(preview.voucher ?? '')}`,
    },
  },
  run: (ctx, { journal_entry_id, customer_id }, { dryRun }) => setEuSaleBuyer(ctx, journal_entry_id, customer_id, { dryRun }),
})

// ---------------------------------------------------------------------------
// "Inget underlag krävs"
// ---------------------------------------------------------------------------

const NO_DOC_REASON = z
  .string()
  .trim()
  .max(200)
  .nullable()
  .optional()
  .describe('Why no external underlag exists, e.g. "Avskrivning enligt plan" (max 200 characters).')

const NO_DOC_BASIS =
  'BFL 5 kap 6 § requires a verifikation for every affärshändelse; where no external underlag exists (avskrivning, periodisering, internal transfer) the verifikation itself is the documentation. The flag records that judgement and removes the entry from the missing-underlag worklist. It is stored beside the verifikat, which is not changed, and the audit log records who set it.'

export const journalEntriesSetNoDocumentRequired = defineOperation({
  id: 'journal-entries.set-no-document-required',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Mark a verifikat as "Inget underlag krävs" (no supporting document required).',
    description: `${NO_DOC_BASIS} Setting it again replaces the reason. Idempotent. Dry-runnable.`,
    useWhen:
      'The user confirms a verifikat has no external underlag by nature (avskrivning, periodisering, bokslutspost, transfer between own accounts), or that an imported verifikat\'s underlag is kept with the earlier books (previous system, byrå or paper), and it should stop showing as missing underlag.',
    doNotUseFor:
      'Hiding a purchase or sale whose receipt or invoice is simply missing: that underlag must be found and attached (POST /documents), not waived.',
    pitfalls: [
      'Only mark what genuinely has no external underlag, or imported underlag the user confirms is kept with the earlier books: a waived receipt is a compliance gap, not a fix.',
      'Undo with DELETE /journal-entries/{id}/no-document-required.',
    ],
    example: {
      request: { reason: 'Avskrivning enligt plan' },
      response: {
        data: { journal_entry_id: '0e9c…', exempted: true, reason: 'Avskrivning enligt plan' },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({ journal_entry_id: JOURNAL_ENTRY_ID, reason: NO_DOC_REASON }),
  output: z.object({ journal_entry_id: z.string().uuid(), exempted: z.literal(true), reason: z.string().nullable() }),
  errorCodes: ['JOURNAL_ENTRY_NOT_FOUND', 'NO_DOC_REQUIRED_FAILED'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/journal-entries/:id/no-document-required',
    pathParams: { id: 'journal_entry_id' },
  },
  run: async (ctx, { journal_entry_id, reason }, { dryRun }) => {
    const outcome = await setNoDocumentRequired(ctx, journal_entry_id, reason ?? null, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ...outcome, data: { journal_entry_id, exempted: true as const, reason: outcome.data.reason } }
  },
})

export const journalEntriesClearNoDocumentRequired = defineOperation({
  id: 'journal-entries.clear-no-document-required',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Remove the "Inget underlag krävs" mark from a verifikat.',
    description:
      'The verifikat shows as missing underlag again until a document is attached. Clearing a mark that is not set succeeds with removed=false. Idempotent. Dry-runnable.',
    useWhen: 'A verifikat was marked by mistake and does need an underlag.',
    doNotUseFor: 'Detaching a document (documents have their own endpoints).',
    pitfalls: ['The mark is company-shared: any member with write access may clear it; the audit log records who did.'],
    example: {
      response: { data: { journal_entry_id: '0e9c…', exempted: false, removed: true }, meta: META_EXAMPLE },
    },
  },
  input: z.object({ journal_entry_id: JOURNAL_ENTRY_ID }),
  output: z.object({ journal_entry_id: z.string().uuid(), exempted: z.literal(false), removed: z.boolean() }),
  errorCodes: ['NO_DOC_REQUIRED_FAILED'],
  http: {
    method: 'DELETE',
    path: '/api/v1/companies/:companyId/journal-entries/:id/no-document-required',
    pathParams: { id: 'journal_entry_id' },
  },
  run: (ctx, { journal_entry_id }, { dryRun }) => clearNoDocumentRequired(ctx, journal_entry_id, { dryRun }),
})

export const journalEntriesBatchNoDocumentRequired = defineOperation({
  id: 'journal-entries.batch-no-document-required',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Mark many posted verifikat as "Inget underlag krävs" in one call.',
    description: `${NO_DOC_BASIS} Only posted verifikat of this company whose type normally needs an underlag are marked; every other id is returned in skipped_ids, never an error. Already-marked entries keep their existing reason. At most ${NO_DOC_BATCH_MAX} ids. Idempotent. Dry-runnable: the dry run lists what would be marked and what is skipped.`,
    useWhen:
      'Clearing many entries out of the missing-underlag worklist after the user has reviewed them: entries with no external underlag by nature, or SIE-imported verifikat whose underlag the user confirms is kept with the earlier books (reason "Underlag arkiverat utanför Accounted (tidigare system eller papper)").',
    doNotUseFor: 'Waiving receipts that are missing: find and attach them instead.',
    pitfalls: [
      'Check data.skipped_ids: drafts, reversed entries, other companies\' ids and entry types that never need an underlag are skipped.',
      'data.exempted counts the ids processed, including ones already marked.',
    ],
    example: {
      request: { journal_entry_ids: ['0e9c…', '7b3a…'], reason: 'Bokslutspost, egen handling' },
      response: {
        data: { exempted: 1, journal_entry_ids: ['0e9c…'], skipped_ids: ['7b3a…'] },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({
    journal_entry_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(NO_DOC_BATCH_MAX)
      .describe(`Verifikat ids, 1 to ${NO_DOC_BATCH_MAX}.`),
    reason: NO_DOC_REASON,
  }),
  output: z.object({
    exempted: z.number().int(),
    journal_entry_ids: z.array(z.string().uuid()),
    skipped_ids: z.array(z.string()),
  }),
  errorCodes: ['NO_DOC_REQUIRED_FAILED'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/journal-entries/no-document-required' },
  mcp: {
    name: 'gnubok_mark_no_document_required',
    title: 'Mark Vouchers as No Underlag Required',
    description:
      'Stage "Inget underlag krävs" on posted verifikat: none by nature (avskrivning, periodisering, bokslutspost), or imported ones whose underlag the user confirms is kept with the earlier books. Never for a missing receipt.',
    // English too, for guessed waiver names (waive_document_requirement).
    // Matching only: the description's rule, never for a missing receipt, stands.
    keywords: ['inget underlag krävs', 'saknat underlag', 'underlag saknas', 'egen handling', 'utan underlag', 'waive', 'waiver', 'not required', 'no document needed'],
    stage: {
      pendingType: 'mark_no_document_required',
      title: (input) => {
        const n = new Set(Array.isArray(input.journal_entry_ids) ? input.journal_entry_ids : []).size
        return n === 1 ? stagedTitle('mark_no_document_required_one')`Inget underlag krävs för 1 verifikat` : stagedTitle('mark_no_document_required')`Inget underlag krävs för ${n} verifikat`
      },
    },
  },
  run: (ctx, { journal_entry_ids, reason }, { dryRun }) =>
    batchSetNoDocumentRequired(ctx, journal_entry_ids, reason ?? null, { dryRun }),
})

export const journalEntriesFilterNoDocumentRequired = defineOperation({
  id: 'journal-entries.filter-no-document-required',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Mark every verifikat missing underlag in a period, series or date range as "Inget underlag krävs", in one call.',
    description: `${NO_DOC_BASIS} The set is the one the verifikat list shows under Visa saknade underlag, narrowed by period, series and dates and taken across every page: the list's Markera alla utan underlag for an agent, where the id batch takes at most ${NO_DOC_BATCH_MAX} ids. Imported verifikat, whose underlag is expected where the earlier books were kept, are not in the set unless include_imported. At least one of period_id, series, date_from or date_to. Idempotent. Dry-runnable: the dry run counts what would be marked.`,
    useWhen:
      'The user has confirmed that every verifikat missing underlag in a range has none by nature (bokslutsposter, periodiseringar, transfers between own accounts) and wants them out of the worklist without approving page after page of ids.',
    doNotUseFor:
      'Waiving receipts that are missing (find and attach them), or imported verifikat: their underlag is expected where the earlier books were kept, so they need no mark.',
    pitfalls: [
      'Dry-run first and tell the user the count (data.would_exempt) before staging it.',
      'The write reads the set again when it runs: a verifikat booked into the range after the dry run is marked too.',
      'Undo per verifikat with DELETE /journal-entries/{id}/no-document-required.',
    ],
    example: {
      request: { period_id: '3f1a…', series: 'C', reason: 'Bokslutsposter, egen handling' },
      response: { data: { exempted: 42 }, meta: META_EXAMPLE },
    },
  },
  input: z
    .object({
      period_id: z.string().uuid().optional().describe('Räkenskapsår (fiscal period id) the verifikat belong to.'),
      series: z
        .string()
        .regex(/^[A-Z]$/, 'One verifikationsserie letter, A-Z')
        .optional()
        .describe('One verifikationsserie, A-Z.'),
      date_from: isoDateSchema.optional().describe('First entry date, YYYY-MM-DD.'),
      date_to: isoDateSchema.optional().describe('Last entry date, YYYY-MM-DD.'),
      include_imported: z
        .boolean()
        .optional()
        .describe('Also imported verifikat, whose underlag is expected where the earlier books were kept. Default false: they need no mark.'),
      reason: NO_DOC_REASON,
    })
    .refine((v) => !!(v.period_id || v.series || v.date_from || v.date_to), {
      message: 'Send at least one of period_id, series, date_from or date_to.',
    }),
  output: z.object({ exempted: z.number().int() }),
  errorCodes: ['NO_DOC_REQUIRED_FAILED', 'VALIDATION_ERROR'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/journal-entries/no-document-required/by-filter' },
  mcp: {
    name: 'gnubok_mark_no_document_required_by_filter',
    title: 'Mark Missing Underlag by Filter',
    description:
      'Stage "Inget underlag krävs" on every verifikat missing underlag in a period, series or date range, across all pages (dry-run counts them). Only what has no underlag by nature; imported verifikat need no mark.',
    // The id batch keeps the waiver words (guessed waiver names find it
    // first); this one is found by range: all of them, a series, a year.
    keywords: ['markera alla utan underlag', 'alla saknade underlag', 'saknade underlag per serie', 'saknade underlag per räkenskapsår', 'by filter', 'bulk no document required'],
    stage: {
      pendingType: 'mark_no_document_required_by_filter',
      title: (input) => {
        const series = typeof input.series === 'string' ? stagedTitle('voucher_series')`serie ${input.series}` : null
        const range =
          typeof input.date_from === 'string' || typeof input.date_to === 'string'
            ? mapTitleText(
                stagedTitle('date_range')`${typeof input.date_from === 'string' ? input.date_from : ''} till ${typeof input.date_to === 'string' ? input.date_to : ''}`,
                (text) => text.trim(),
              )
            : null
        const title =
          series && range
            ? stagedTitle('mark_no_document_required_in_both')`Inget underlag krävs för saknade underlag i ${series}, ${range}`
            : series || range
              ? stagedTitle('mark_no_document_required_in')`Inget underlag krävs för saknade underlag i ${series ?? range}`
              : stagedTitle('mark_no_document_required_in_fiscal_year')`Inget underlag krävs för saknade underlag i räkenskapsåret`
        // The approver is told when the set also takes the imported
        // verifikat, whose underlag is in the earlier system.
        return input.include_imported === true
          ? stagedTitle('mark_no_document_required_with_imported')`${title}, även importerade verifikat`
          : title
      },
    },
  },
  run: (ctx, { period_id, series, date_from, date_to, include_imported, reason }, { dryRun }) =>
    filterSetNoDocumentRequired(
      ctx,
      { periodId: period_id, series, dateFrom: date_from, dateTo: date_to, includeImported: include_imported === true },
      reason ?? null,
      { dryRun },
    ),
})

// ---------------------------------------------------------------------------
// journal-entries.rattelse-log (read)
// ---------------------------------------------------------------------------

const RattelseLogRow = z.object({
  rattelse_id: z.string().uuid(),
  rattelse_type: z.string().describe('metadata (text/date) or lines (strike and replace).'),
  old_description: z.string().nullable(),
  new_description: z.string().nullable(),
  old_entry_date: z.string().nullable(),
  new_entry_date: z.string().nullable(),
  struck_lines: z.array(z.record(z.string(), z.unknown())).nullable().describe('Snapshots of the struck lines.'),
  added_lines: z.array(z.record(z.string(), z.unknown())).nullable().describe('The lines added in their place.'),
  actor: z.string().uuid().nullable(),
  actor_label: z.string().nullable().describe('Who made the rättelse (profile name or email).'),
  created_at: z.string(),
  source: z.string().nullable().describe('sie_import when the correction history came from an imported SIE file.'),
  external_signature: z.string().nullable().describe('Who corrected it in the source system, for SIE-imported history.'),
})

export const journalEntriesRattelseLog = defineOperation({
  id: 'journal-entries.rattelse-log',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Read the inline rättelse history of a verifikat, newest first.',
    description:
      'The immutable who/when trail behind every metadata rättelse and line strike on the verifikat (BFL 5 kap 5 §): old and new text and date, snapshots of struck and added lines, the actor and when. Rows with source sie_import carry correction history from an imported SIE file (#BTRANS/#RTRANS) and name the corrector in external_signature. Storno corrections are not here: they are separate verifikat linked by reverses_id/correction_of_id.',
    useWhen: 'Explaining how a verifikat came to look as it does, or checking what an inline rättelse changed before correcting it again.',
    doNotUseFor: 'Storno chains (read the linked verifikat) or the company-wide change history (behandlingshistorik report).',
    pitfalls: ['An entry of another company answers 404, never an empty list.'],
    example: {
      response: {
        data: {
          journal_entry_id: '7b3a…',
          entries: [
          {
            rattelse_id: '5c1e…',
            rattelse_type: 'lines',
            old_description: null,
            new_description: null,
            old_entry_date: null,
            new_entry_date: null,
            struck_lines: [{ account_number: '5410', debit_amount: 500, credit_amount: 0 }],
            added_lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0 }],
            actor: '9d2b…',
            actor_label: 'Anna Svensson',
            created_at: '2026-09-12T08:14:00Z',
            source: null,
            external_signature: null,
          },
          ],
        },
        meta: META_EXAMPLE,
      },
    },
  },
  input: z.object({ journal_entry_id: JOURNAL_ENTRY_ID }),
  output: z.object({ journal_entry_id: z.string().uuid(), entries: z.array(RattelseLogRow) }),
  errorCodes: ['JOURNAL_ENTRY_NOT_FOUND', 'JOURNAL_RATTELSE_LOG_FAILED'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/journal-entries/:id/rattelse-log',
    pathParams: { id: 'journal_entry_id' },
  },
  mcp: {
    name: 'gnubok_get_rattelse_log',
    title: 'Voucher Rättelse Log',
    description:
      'Read the who/when history of inline rättelser on one verifikat (text/date changes, struck and added lines), newest first. Storno corrections are separate verifikat, not listed here.',
    keywords: ['rättelsehistorik', 'rättelselogg', 'vem ändrade', 'strukna rader', 'ändringshistorik verifikat'],
  },
  // v1 and MCP run on a service-role client, which can read the actor
  // profiles the log names (scoped to those ids).
  run: async (ctx, { journal_entry_id }) => {
    const outcome = await getJournalEntryRattelseLog(ctx, journal_entry_id)
    if (!outcome.ok || outcome.dryRun) return outcome
    // Qualified ids for machine doors (the dashboard reads the service's own rows).
    const entries = (outcome.data as Array<Record<string, unknown>>).map(({ id, ...row }) => ({
      rattelse_id: id as string,
      ...row,
    })) as z.infer<typeof RattelseLogRow>[]
    return { ok: true, data: { journal_entry_id, entries } }
  },
})
