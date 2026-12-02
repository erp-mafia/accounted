/**
 * A verifikat someone typed by hand meets the bank rows that are already in.
 *
 * The bank matcher links a bank row to the verifikat that books it when the
 * row arrives (a bank sync, a bank file) or when the books do (a SIE import).
 * A verifikat typed afterwards on a bank account, for a row that was already
 * there, met nothing: the row stayed under Att bokföra with Bokför beside the
 * verifikat that books it, which invites booking the money twice (crm#1958:
 * a bank booking reversed and typed again by hand).
 *
 * So every door that posts a typed verifikat runs the same matcher for that
 * verifikat once it is posted: the voucher form and its drafts, the v1
 * commit, the chat's create_voucher, and an inbox underlag booked on the
 * person's own lines with no bank row named (inbox-book-direct.ts). So does
 * every rättelse a person or an agent makes (linkOpenBankRowsToCorrectedVoucher):
 * an inline rättelse that gives a posted verifikat a line on a bank account or
 * moves its date, and a storno rättelse or a move to another date, whose
 * corrected verifikat is a new one: the verifikat books the row only from then
 * on. Nothing here decides what a match is:
 * tryReconcileTransaction does, with the unattended floor and the writes of
 * every other sweep (the link, its behandlingshistorik row, the event). Same
 * amount on the same date on the same account links the row; a date a few
 * days off leaves a suggestion on the row for a person to confirm.
 *
 * It never guesses. The run covers every open row and every unlinked
 * verifikat of the account inside the window (the verifikat's date, the reach
 * of the date rule to each side) and keeps this verifikat's match only when
 * nothing there rivals it: two open rows that fit equally, or another
 * unlinked verifikat that books the same row, leave everything as it was for
 * a person to pick (runReconciliation's onlyJournalEntryIds).
 *
 * Which accounts carry bank rows is cash_accounts' answer, never an account
 * range: a card or a payout account has rows too. A company with no
 * cash_accounts row is left as it was (the sweep never widens a named account
 * to the pooled 1930 run). A verifikat between two accounts that both carry
 * rows (a transfer between own accounts, a card or a payout account) gets a
 * row on each: each account's run asks about the line on that account, and
 * the row the first run linked sits on the other account, so the second
 * account's run still finds the verifikat, as a second leg that takes its row
 * only when nothing rivals it (runReconciliation, as for every verifikat
 * here).
 *
 * The other order, a typed verifikat for a row that is booked already, is the
 * warning the same doors give before posting (voucher-duplicate-check.ts,
 * BANK_MOVEMENT_ALREADY_BOOKED).
 *
 * A door that books a bank row (categorize, the typed-lines dialog, bulk
 * book, and Bokför direkt or the Inkorg's one click against a bank row) asks
 * the same for the verifikat it posted, on its other accounts only
 * (linkOtherAccountRows): the row it booked holds the line on its own
 * account, and the other side of a transfer between own accounts, a card
 * bill or a payout has a row of its own that would otherwise wait under Att
 * bokföra and invite a second booking of the transfer.
 *
 * "Markera som betald" names no bank row either: the payment verifikat of a
 * customer invoice (settleInvoicePayment, the kontantfaktura included) or a
 * supplier invoice (bookSupplierSettlement) asks the same once the payment
 * is committed, for the account it debits or credits
 * (linkOpenBankRowsToInvoicePayment). A row it links gets the invoice's tag
 * as well, as a row matched to the invoice from the bank side has. The
 * refund of a kreditfaktura through the same button is not asked.
 *
 * Best-effort: the verifikat is posted whatever happens here. A failure is
 * logged and the row stays open for Matcha mot befintlig verifikation.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'
import { MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import { addDaysIso } from '@/lib/dates/iso'
import { autoReconcileTransactionForLinkedVoucher, MATCH_DATE_RANGE_DAYS } from './bank-reconciliation'
import { runUnattendedReconciliationSweep } from './unattended-sweep'

export interface PostedTypedVoucher {
  journalEntryId: string
  entryDate: string
  lines: ReadonlyArray<{ account_number: string }>
}

export interface VoucherBankLinkResult {
  /** Open bank rows now linked to the verifikat. */
  linked: number
  /** Open bank rows that carry the verifikat as a suggestion. */
  suggested: number
}

export async function linkOpenBankRowsToVoucher(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  voucher: PostedTypedVoucher,
  log: Logger,
): Promise<VoucherBankLinkResult> {
  const ledgerAccounts = [...new Set(voucher.lines.map((line) => line.account_number))]
  if (ledgerAccounts.length === 0) return { linked: 0, suggested: 0 }
  try {
    const sweep = await runUnattendedReconciliationSweep(supabase, companyId, userId, {
      dateFrom: addDaysIso(voucher.entryDate, -MATCH_DATE_RANGE_DAYS),
      dateTo: addDaysIso(voucher.entryDate, MATCH_DATE_RANGE_DAYS),
      ledgerAccounts,
      journalEntryIds: [voucher.journalEntryId],
    })
    if (sweep.errors > 0) {
      log.warn('typed verifikat posted, the bank matcher ran with errors; a bank row may still be open', {
        companyId,
        journalEntryId: voucher.journalEntryId,
        errors: sweep.errors,
      })
    }
    if (sweep.applied > 0 || sweep.suggested > 0) {
      log.info('typed verifikat met its open bank rows', {
        companyId,
        journalEntryId: voucher.journalEntryId,
        linked: sweep.applied,
        suggested: sweep.suggested,
      })
    }
    return { linked: sweep.applied, suggested: sweep.suggested }
  } catch (err) {
    log.error('typed verifikat posted but the bank matcher failed; its bank row stays open', err as Error, {
      companyId,
      journalEntryId: voucher.journalEntryId,
    })
    return { linked: 0, suggested: 0 }
  }
}

/**
 * The payment verifikat "Markera som betald" posted for an invoice meets the
 * open bank row it books: the matcher's rule, as for a typed verifikat (see
 * the top). A row it links is then tagged with the invoice, by the door that
 * tags the row holding a verifikat an invoice was linked to
 * (autoReconcileTransactionForLinkedVoucher, which only tags a row that holds
 * the verifikat already). Without the tag the row reads as a booked payment
 * that belongs to no invoice, and the duplicate-payment guard warns about it
 * when the counterparty's next invoice of the same amount is paid. A row left
 * with a suggestion is not tagged: nothing holds the verifikat yet.
 * Best-effort like the link itself: the payment stands whatever happens here.
 */
export async function linkOpenBankRowsToInvoicePayment(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  voucher: PostedTypedVoucher,
  invoice: { invoiceId: string } | { supplierInvoiceId: string },
  log: Logger,
): Promise<VoucherBankLinkResult> {
  const result = await linkOpenBankRowsToVoucher(supabase, companyId, userId, voucher, log)
  if (result.linked === 0) return result
  try {
    await autoReconcileTransactionForLinkedVoucher(supabase, companyId, userId, voucher.journalEntryId, invoice)
  } catch (err) {
    log.error('payment verifikat linked to its bank row but the invoice tag failed', err as Error, {
      companyId,
      journalEntryId: voucher.journalEntryId,
    })
  }
  return result
}

/**
 * The door that booked a bank row asks about `voucher` on its other accounts
 * (see the top). `bookedAccounts` are the booked rows' own ledger accounts,
 * left out: those rows hold their lines already.
 */
export function linkOtherAccountRows(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  voucher: PostedTypedVoucher,
  bookedAccounts: readonly string[],
  log: Logger,
): Promise<VoucherBankLinkResult> {
  const own = new Set(bookedAccounts)
  const lines = voucher.lines.filter((line) => !own.has(line.account_number))
  return linkOpenBankRowsToVoucher(supabase, companyId, userId, { ...voucher, lines }, log)
}

/**
 * The same meeting for a posted verifikat a rättelse left: one an inline
 * rättelse changed inside itself (correct_entry_lines_inline,
 * correct_entry_metadata), or the corrected verifikat a storno rättelse or a
 * move to another date posted (correctEntry). A line added on a bank account
 * books the row from now on, and so does a date moved onto the row's date or
 * an amount corrected to the row's. A card purchase typed on 2330 and given
 * its payment from 1930 by a rättelse an hour later left the row open beside
 * the verifikat that books it. The verifikat is read as the rättelse left it,
 * every line it has now; one that is no longer posted meets nothing, and
 * neither does one somebody once unlinked from a bank row (koppla bort), nor
 * a later rättelse of one they did, however many steps down the chain: that
 * was a person's answer, and no unattended run gives it again. A chain longer
 * than the walk reads (MAX_CHAIN_WALK) is left to a person too. A corrected
 * verifikat that took over its original's bank row (the storno service moves
 * it) is held by that row on that row's account; on another bank-fed account
 * it is a second leg, which takes that account's row only when nothing rivals
 * it, as in every sweep. A rättelse whose original still stands (a locked
 * year's verifikat corrected in the first open period), or a later rättelse
 * of one, meets nothing either: its bank line restates the original's, whose
 * money moved with the original's own row. Best-effort, as above: the
 * rättelse stands whatever happens here.
 */
export async function linkOpenBankRowsToCorrectedVoucher(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  journalEntryId: string,
  log: Logger,
): Promise<VoucherBankLinkResult> {
  try {
    const { data: entry, error } = await supabase
      .from('journal_entries')
      .select('entry_date, status, correction_of_id, lines:journal_entry_lines(account_number)')
      .eq('id', journalEntryId)
      .eq('company_id', companyId)
      .maybeSingle<{
        entry_date: string
        status: string
        correction_of_id: string | null
        lines: Array<{ account_number: string }> | null
      }>()
    if (error) throw new Error(error.message)
    if (entry?.status !== 'posted') return { linked: 0, suggested: 0 }
    const chain = await correctionChainOf(supabase, companyId, entry.correction_of_id)
    if (!chain.complete) {
      log.info('verifikat corrected; its rättelse chain runs past what the walk reads, so the bank matcher leaves it to a person', {
        companyId,
        journalEntryId,
      })
      return { linked: 0, suggested: 0 }
    }
    if (chain.originalStands) {
      log.info('verifikat corrected; a rättelse of a verifikat that still stands, so its bank row stays with that verifikat', {
        companyId,
        journalEntryId,
      })
      return { linked: 0, suggested: 0 }
    }
    const unlinked = await Promise.all([journalEntryId, ...chain.ids].map(wasUnlinkedFromBankRow))
    if (unlinked.some(Boolean)) {
      log.info('verifikat corrected; once unlinked from a bank row, so the bank matcher leaves it to a person', {
        companyId,
        journalEntryId,
      })
      return { linked: 0, suggested: 0 }
    }
    return await linkOpenBankRowsToVoucher(
      supabase,
      companyId,
      userId,
      { journalEntryId, entryDate: entry.entry_date, lines: entry.lines ?? [] },
      log,
    )
  } catch (err) {
    log.error('verifikat corrected but reading it for the bank matcher failed; its bank row stays open', err as Error, {
      companyId,
      journalEntryId,
    })
    return { linked: 0, suggested: 0 }
  }
}

/**
 * The verifikat a rättelse chain leads back through, by correction_of_id,
 * from `parentId` to the chain's start, and whether one of them still stands
 * (posted): a rättelse moved to the first open period leaves its original so,
 * however many rättelser follow. A cycle or a parent not found ends the walk.
 * It reads at most MAX_CHAIN_WALK steps; `complete` is false when the chain
 * goes on past them, and what was not read could be unlinked or still stand.
 * The core walker (correction-chain.ts) answers a chain's depth and root;
 * this one needs every step's id and status.
 */
async function correctionChainOf(
  supabase: SupabaseClient,
  companyId: string,
  parentId: string | null,
): Promise<{ ids: string[]; originalStands: boolean; complete: boolean }> {
  const ids: string[] = []
  let originalStands = false
  let next = parentId
  while (next && !ids.includes(next)) {
    if (ids.length === MAX_CHAIN_WALK) return { ids, originalStands, complete: false }
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, status, correction_of_id')
      .eq('id', next)
      .eq('company_id', companyId)
      .maybeSingle<{ id: string; status: string; correction_of_id: string | null }>()
    if (error) throw new Error(error.message)
    if (!data) break
    originalStands ||= data.status === 'posted'
    ids.push(data.id)
    next = data.correction_of_id
  }
  return { ids, originalStands, complete: true }
}

/**
 * Whether somebody once unlinked this verifikat from a bank row: koppla bort
 * (unlinkReconciliation) leaves an 'unmatched' row in the behandlingshistorik
 * that names it, as the row's pointer (journal_entry_id) or, since a split
 * row's every verifikat is named, in journal_entry_ids; some writers name
 * only the pointer. An 'unmatched' row with a reason is not one: ignoring a
 * row releases a pointer at a verifikat that books no bank line, or is no
 * longer posted (lib/transactions/ignore.ts), and says nothing about the
 * verifikat's own bank line. Most rows of that log carry no company_id,
 * which RLS hides from a session, so it is read with the service client, by
 * the verifikat's id: the caller has read the verifikat in its company.
 */
async function wasUnlinkedFromBankRow(journalEntryId: string): Promise<boolean> {
  const db = createServiceClient()
  const unlinks = () =>
    db.from('payment_match_log').select('id').eq('action', 'unmatched').is('previous_state->>reason', null).limit(1)
  const answers = await Promise.all([
    unlinks().eq('previous_state->>journal_entry_id', journalEntryId),
    unlinks().contains('previous_state', { journal_entry_ids: [journalEntryId] }),
  ])
  for (const { error } of answers) {
    if (error) throw new Error(error.message)
  }
  return answers.some(({ data }) => (data ?? []).length > 0)
}
