import type { SupabaseClient } from '@supabase/supabase-js'
import { getSuggestedTemplates, buildCounterpartySuggestion, matchedRuleProposals } from './category-suggestions'
import {
  bindTemplateToSettlementAccount,
  contradictsLearnedDirection,
  findCounterpartyTemplatesBatch,
  findSwitchedOffCounterpartyRules,
  readSwitchedOffRulesByName,
  type SwitchedOffCounterpartyRule,
  type CounterpartyTemplateMatch,
} from '@/lib/bookkeeping/counterparty-templates'
import { loadCounterLegTopology, type CounterLegTopology } from '@/lib/cash-accounts/service'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { invoiceBookingMoment } from '@/lib/bookkeeping/booking-mode'
import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { learnedReverseChargeKind } from '@/lib/bookkeeping/learned-reverse-charge-box'
import { businessAccountOfLines, carriesBasisPair } from '@/lib/suggestion-log/business-account'
import type { AssistantRead } from '@/lib/agent/categorize/read'
import { ASSISTANT_READS } from '@/lib/composition/assistant-reads'
import { CLEARING_PROPOSERS } from '@/lib/composition/clearing-proposals'
import { createLogger } from '@/lib/logger'
import { booksRevenue, booksSwedishInputVat, proposalFromTemplate, readFitsBox, reverseChargeBoxesOf, slateAccount, type BookingProposal, type OwnTransferPair } from '@/lib/bookkeeping/proposal'
import { getTemplateById } from '@/lib/bookkeeping/booking-templates'
import { isKronorCurrency, resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { isSkatteverketPayment, mayCarrySkattekontoOcr } from '@/lib/bookkeeping/skatteverket-payment'
import { ownSkattekontoOcrFor } from '@/lib/bookkeeping/own-skattekonto-ocr'
import { ASSISTANT_LIKELY, COUNTERPART_SEEN_FOR_DIRECT, type DirectBookingSettings } from './direct-booking'
import { readDirectBookingSettings } from './direct-booking-settings'
import { proposeClearings } from './clearing-proposals'
import { loadActiveBookingReviewRules } from '@/lib/booking-review/rules'
import { markBlockedProposals } from '@/lib/booking-review/proposals'
import { matchBookingOfRows } from '@/lib/booking-review/check'
import { isAutoLearnedMappingRule, mappingRulesBesideSwitchedOff, mappingRulesRead, readsAutoLearnedMappingRules } from '@/lib/bookkeeping/mapping-engine'
import { isBookingPrecedentEnabled } from '@/lib/env/booking-precedent-switch'
import { loadBookingPrecedents, loadPrecedentLines, loadPrecedentTransfers, precedentProposal, type PrecedentBooking, type PrecedentLines } from './booking-precedent'
import { markUnconfirmedReverseChargeBoxes } from './reverse-charge-box-evidence'
import { isManagedPaymentsRow } from './managed-payments'
import { leadWithOwnAccount, loadOwnAccountTransfers } from './own-account-proposal'
import { memoryAccountsFor, memoryProposal, type MemoryAccount, type MemoryFact } from './memory-account'
import { leadWithOwnTransfer, loadOwnTransferProposals } from './own-transfer'
import { SAVED_FACTS } from '@/lib/composition/saved-facts'
import { readSkattekontoInBooksOrDefault } from '@/lib/company/skattekonto-in-books'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { listRowsToProposeNothingFor } from '@/lib/worklist/paid-twice'
import type { Transaction, EntityType, CategorizationTemplate, MappingRule } from '@/types'

/**
 * The proposals for a batch of transactions: the one place that asks every
 * source. The transactions page, the assistant's candidate slate and the
 * MCP suggestion tool all call this, so a person, the model and Claude see
 * the same recommendation with the same evidence.
 *
 * Order per row: the company's learned counterpart first, then a mapping
 * rule that matched, the account the company's saved memory names for the
 * counterparty (./memory-account.ts) unless one of those already books it,
 * the transfer between two own accounts that the row and an open row on the
 * other account make together (./own-transfer.ts), which leads a counterpart
 * no person has confirmed too,
 * the assistant's stored read when at least likely, the catalog's keyword
 * and MCC matches, an unsure assistant read, and last templates a rule
 * merely points at (picker only). A weak counterpart match the stored read
 * booked differently keeps its place but is marked contested, which takes it
 * off the row (contestCounterpart below), unless the saved memory names its
 * account: the company has said where it goes, and the read never saw that. A
 * proposal the read puts in another reverse-charge box keeps its place and
 * carries the read's box, which sends it to a review (disputeReverseChargeBox).
 * So does a learned pair whose reverse-charge box nothing confirms
 * (markUnconfirmedReverseChargeBoxes). A learned pair that remembers another
 * box than the default is proposed in it, always into a review
 * (remembered_reverse_charge_kind).
 * A payment to Skatteverket is the exception to all of it: it leads with the
 * skattekonto, and no learned counterpart is offered for it (leadWithSkattekonto).
 * Money another block already booked onto a clearing account (the till's
 * card and Swish on 1686) leads above everything, since any other booking
 * of it counts the revenue twice (leadWithClearing); it never books from
 * the row, and no proposal that books the row as revenue stays beside it.
 *
 * For a company in BOOKING_PRECEDENT_COMPANY_IDS, a row no counterparty rule
 * matches and no rule of the company's own proposes for leads with how the
 * company last booked that counterparty (source 'precedent',
 * ./booking-precedent.ts): first in the list, ahead of the assistant, the
 * catalog and a system default, and always into a review. A counterparty
 * rule the company switched off silences it, as it silences the rule; a
 * payment to Skatteverket never gets one; a clearing proposal still leads
 * above it. Every other company's list is what it was.
 *
 * With opts.withPrecedentLines (the MCP suggestion tool, for any company),
 * a row whose newest earlier booking of the same counterparty and amount no
 * one account states gets that verifikat's lines (precedent_lines,
 * ./booking-precedent.ts precedentLines): the rows a precedent may be
 * proposed for, a learned counterpart's included, less those a clearing
 * proposal leads, a sale Stripe made as the seller, lines a booking
 * review rule matches, and a reverse-charge purchase on one cost account
 * beside a learned pair that remembers its box (the pair is that booking, in
 * the box it was last booked in). Not in `proposals`:
 * the categorize door books one account, so the app offers no such booking.
 * A row whose newest earlier booking moved money between two of the
 * company's own accounts gets that transfer as a precedent
 * (precedentTransferProposal), ahead of the other sources, where no
 * counterparty rule matches it.
 *
 * An auto-learned mapping row of a counterparty rule the company switched
 * off proposes nothing (mappingRulesBesideSwitchedOff): the pause in Regler
 * silences the learned row the same booking wrote.
 *
 * For a company whose auto-learned mapping rows are not read
 * (lib/bookkeeping/mapping-engine.ts readsAutoLearnedMappingRules), such a
 * row proposes nothing. Where one would have proposed, the assistant's
 * proposal carries replaces_learned_rule and never books without a review:
 * the row is not booked by one click on a read where a rule stood before.
 *
 * Last, a booking review rule (lib/booking-review, accounted#130 step 2)
 * marks every proposal it matches review_blocked: it keeps its place, and
 * never books without a person's review (reviewReason 'booking_blocked').
 */
/**
 * The rules behind a bank line's suggestions, recorded with every decision
 * as suggestion_log.rule_version (with the program version, which pins the
 * exact code). Bump by hand when what proposeForTransactions offers for the
 * same row changes on purpose (a source added or dropped, the order, the
 * contest or box-dispute rules), or when what counts as booked the proposed
 * way does (matches_final, through businessAccountOfLines): a count over
 * decisions can then tell the two gradings apart.
 */
export const BANK_PROPOSAL_RULES_REVISION = 'bank-proposals.15'

/**
 * The revision the proposals of this company come from: the common one, or
 * with a suffix for a company in BOOKING_PRECEDENT_COMPANY_IDS, whose rows
 * are proposed for by other rules (a precedent source, no auto-learned
 * mapping rows). Bump the suffix when those rules change.
 */
export function bankProposalRulesRevision(companyId: string): string {
  return isBookingPrecedentEnabled(companyId) ? `${BANK_PROPOSAL_RULES_REVISION}+precedent.1` : BANK_PROPOSAL_RULES_REVISION
}

const log = createLogger('transactions/propose')

export interface Proposed {
  proposals: Record<string, BookingProposal[]>
  /** Fresh stored reads by transaction id, so a review opens with the assistant's line. */
  assistant_reads: Record<string, AssistantRead>
  /**
   * The company's one-click switch, read with the proposals: what every
   * surface passes to reviewReason (./direct-booking.ts) beside a proposal.
   */
  direct_booking: DirectBookingSettings
  /** With opts.withPrecedentLines: an earlier verifikat's lines by transaction id (see above). */
  precedent_lines?: Record<string, PrecedentLines>
  /** The rows proposed nothing for as the extra one of a payment that left the account twice; absent when there is none. */
  paid_twice?: string[]
}

export async function proposeForTransactions(
  supabase: SupabaseClient,
  companyId: string,
  transactions: Transaction[],
  opts: { withReads?: boolean; withPrecedentLines?: boolean } = {},
): Promise<Proposed> {
  const proposals: Record<string, BookingProposal[]> = {}
  const assistant_reads: Record<string, AssistantRead> = {}
  if (transactions.length === 0) return { proposals, assistant_reads, direct_booking: await readDirectBookingSettings(supabase, companyId) }

  // The company's own rules plus the global (null-company) defaults. Two
  // static queries rather than one dynamic `.or('company_id.eq.<id>,...')`,
  // which the no-phantom-columns scanner cannot resolve.
  //
  // The reads below depend only on the company and the rows (and on the
  // company's own OCR, read first and only for a row that needs it), so they
  // run in one round; the proposals are then put together in the same order as
  // before. The suggestions in Transaktioner wait on this.
  const precedentOn = isBookingPrecedentEnabled(companyId)
  const linesOn = opts.withPrecedentLines === true
  const readsPrecedents = precedentOn || linesOn
  // The company's own accounts, read once and only when a rule below asks.
  let topologyRead: Promise<CounterLegTopology | null> | undefined
  const readTopology = () => (topologyRead ??= loadCounterLegTopology(supabase, companyId))
  // The rows that pay Skatteverket, by the company's own OCR too, are booked by
  // rule (leadWithSkattekonto): no source of habit is asked about them. An OCR
  // that could not be read leaves the list standing, asks no habit about the
  // rows it would have settled, and has every proposal reviewed (below).
  const ownOcr = await ownSkattekontoOcrFor(supabase, companyId, transactions).catch((err: unknown) => {
    log.warn("the company's own skattekonto OCR read failed; every suggestion asks for a review", {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  })
  const byHabit = transactions.filter((tx) =>
    ownOcr === undefined && mayCarrySkattekontoOcr(tx) ? false : !isSkatteverketPayment(tx, ownOcr ?? null),
  )
  const clearingsOf = (rows: readonly Transaction[]) => proposeClearings(supabase, companyId, rows, CLEARING_PROPOSERS, log)
  const [companyRules, globalRules, directBookingRead, settingsRead, counterpartyMatches, storedReads, clearings, blockRules, switchedOffRules, switchedOffByName, memoryFacts, ownTransfers, rowsPaidTwice] = await Promise.all([
    supabase
      .from('mapping_rules')
      .select('*')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .order('priority', { ascending: false }),
    supabase
      .from('mapping_rules')
      .select('*')
      .is('company_id', null)
      .eq('is_active', true)
      .order('priority', { ascending: false }),
    readDirectBookingSettings(supabase, companyId),
    supabase
      .from('company_settings')
      .select('entity_type, vat_registered, accounting_method, defer_invoice_booking')
      .eq('company_id', companyId)
      .maybeSingle(),
    // Batch counterparty template matching (one read, in-memory matching)
    findCounterpartyTemplatesBatch(supabase, companyId, byHabit, ownOcr),
    // The assistant's stored reads. Best effort: the list never waits on a
    // failed read of this table.
    opts.withReads !== false
      ? ASSISTANT_READS.load(supabase, companyId, transactions.map((t) => t.id)).catch(() => new Map<string, AssistantRead>())
      : Promise.resolve(null),
    // Best effort, like the reads: the list never waits on a failed proposer.
    clearingsOf(transactions).catch(() => new Map<string, BookingProposal>()),
    loadActiveBookingReviewRules(supabase, companyId),
    // The rows a switched-off counterparty rule would match, read only where
    // precedents are proposed. A failed read answers null: no precedent is
    // then offered at all, since none can be told from a silenced one.
    readsPrecedents
      ? findSwitchedOffCounterpartyRules(supabase, companyId, byHabit, ownOcr).catch((err: unknown) => {
          log.warn('switched-off counterparty rules read failed; no precedent is proposed', {
            companyId,
            error: err instanceof Error ? err.message : String(err),
          })
          return null
        })
      : Promise.resolve(null),
    // The switched-off counterparty rules by name, read where the company's
    // auto-learned rows are read (mappingRulesBesideSwitchedOff). Best
    // effort: a failed read leaves the learned rows as stored.
    readsAutoLearnedMappingRules(companyId)
      ? readSwitchedOffRulesByName(supabase, companyId).catch((err: unknown) => {
          log.warn('switched-off counterparty rules read failed; learned rows are read as stored', {
            companyId,
            error: err instanceof Error ? err.message : String(err),
          })
          return new Map<string, SwitchedOffCounterpartyRule[]>()
        })
      : Promise.resolve(new Map<string, SwitchedOffCounterpartyRule[]>()),
    // The facts the company's agents are given. Best effort, like the reads:
    // a failed read leaves the list as the other sources make it.
    SAVED_FACTS.load(supabase, companyId).catch((err: unknown) => {
      log.warn('saved facts read failed; the list stands without them', {
        companyId,
        error: err instanceof Error ? err.message : String(err),
      })
      return [] as MemoryFact[]
    }),
    // The rows that are one side of a transfer between two own accounts.
    // Best effort, like the reads. It reads the OCR itself: a pair's other side
    // may be a row this list does not hold.
    loadOwnTransferProposals(supabase, companyId, transactions, { readTopology, clearingsOf }).catch((err: unknown) => {
      log.warn('own transfers read failed; the list stands without them', {
        companyId,
        error: err instanceof Error ? err.message : String(err),
      })
      return new Map<string, BookingProposal>()
    }),
    // The rows that are the extra one of a payment that left the account
    // twice. Best effort, like the reads.
    listRowsToProposeNothingFor(supabase, companyId).catch((err: unknown) => {
      log.warn('payments paid twice read failed; the list stands as it is', {
        companyId,
        error: err instanceof Error ? err.message : String(err),
      })
      return [] as string[]
    }),
  ])
  // Without the company's rules or its settings a proposal may be another than
  // the one they would lead to (its account, its moms). The list stands, and
  // every proposal in it is opened before it is booked.
  const unread = companyRules.error ?? globalRules.error ?? settingsRead.error
  if (unread) {
    log.warn('booking rules or settings read failed; every suggestion asks for a review', { companyId, error: unread.message })
  }
  const direct_booking: DirectBookingSettings = unread || ownOcr === undefined ? { enabled: false } : directBookingRead
  const storedRules = [
    ...((companyRules.data ?? []) as MappingRule[]),
    ...((globalRules.data ?? []) as MappingRule[]),
  ]
  // Without the company's auto-learned rows where they are not read
  // (lib/bookkeeping/mapping-engine.ts readsAutoLearnedMappingRules).
  const readRules = mappingRulesRead(companyId, storedRules)
  const unreadRules = readRules.length === storedRules.length ? [] : storedRules.filter(isAutoLearnedMappingRule)
  // Beside the switched-off counterparty rules: a learned row whose rule was paused matches nothing.
  const mappingRules = mappingRulesBesideSwitchedOff(readRules, switchedOffByName)

  const entityType = (settingsRead.data?.entity_type as EntityType) || undefined
  const vatRegistered = (settingsRead.data as { vat_registered?: boolean | null } | null)?.vat_registered
  const bookingMoment = invoiceBookingMoment(settingsRead.data)

  // The one account the saved facts name for a row (./memory-account.ts).
  // Best effort: a failed read of the chart names none.
  const memoryAccounts =
    memoryFacts.length > 0
      ? await memoryAccountsFor(supabase, companyId, byHabit, memoryFacts, ownOcr).catch((err: unknown) => {
          log.warn('saved facts could not be read against the chart; the list stands without them', {
            companyId,
            error: err instanceof Error ? err.message : String(err),
          })
          return new Map<string, MemoryAccount>()
        })
      : new Map<string, MemoryAccount>()

  // The rows an auto-learned rule that is no longer read would have proposed
  // for: the assistant's read may take the row there, but only into a review
  // (replaces_learned_rule below).
  const unreadRuleRows = new Set<string>()
  // A company that keeps its skattekonto outside the books is offered no
  // catalog template that books the skattekonto account
  // (lib/company/skattekonto-in-books.ts). A failed read offers them as before.
  const skattekontoInBooks =
    transactions.length > 0 ? await readSkattekontoInBooksOrDefault(supabase, companyId) : true
  for (const tx of transactions) {
    proposals[tx.id] = await getSuggestedTemplates(tx, entityType, mappingRules, { skattekontoInBooks })
    if (unreadRules.length > 0 && matchedRuleProposals(tx, entityType, unreadRules).length > 0) unreadRuleRows.add(tx.id)
  }

  // Inject counterparty template matches as top suggestions. A learned
  // template can carry the ledger it was learned on. Its bank leg is first
  // put on the transaction's own settlement ledger, the rewrite
  // applySettlementAccount makes at booking (crm#1046: a fee learned on one
  // currency account, offered on another), so the review shows the account
  // the verifikat will carry. Then the same rules guardCounterLegs applies
  // at commit (issue #1643 problem 4) decide what the transactions page is
  // offered, so a suggestion is never shown that the commit guard would
  // refuse, and never withheld that it would book:
  //   - a 19xx leg that is a TWIN of the transaction's own row (same IBAN,
  //     same currency: the stale bank leg of a template learned before a
  //     reconnect moved the account, or the other enabled ledger of one
  //     connection) is rewritten to the settlement ledger; if that leaves
  //     the settlement ledger against itself the suggestion is withheld,
  //   - a remaining 19xx leg in the orphaned set (revoked connection, or a
  //     stale twin of some live account) is a counter-position orphan and
  //     the suggestion is withheld: it would pre-fill a junk balance-sheet
  //     account in the booking dialog.
  // Static library templates only reference BAS business accounts plus the
  // literal 1930 settlement placeholder, so they never need this check.
  // The transaction's OWN settlement ledger is exempt: a transaction still
  // stranded on the orphaned row settles there.
  let counterLegTopology: CounterLegTopology | null | undefined
  const guardLearnedTemplate = async (
    tmpl: CategorizationTemplate,
    tx: Transaction,
  ): Promise<CategorizationTemplate | null> => {
    // A card-shaped ledger may be one of the company's cards: a template that
    // still carries a card's 2890 on its bank leg is bound like a 19xx one.
    const accounts = [
      tmpl.debit_account,
      tmpl.credit_account,
      ...(tmpl.line_pattern ?? []).map((entry) => entry.account),
    ].filter((account) => isCashLedger(account) || isCardLedgerAccount(account))
    if (accounts.length === 0) return tmpl
    if (counterLegTopology === undefined) counterLegTopology = await readTopology()
    if (!counterLegTopology) return tmpl
    const { settlementLedger, twins } = counterLegTopology.contextFor(tx.cash_account_id)

    const bound = settlementLedger
      ? bindTemplateToSettlementAccount(tmpl, tx.amount, settlementLedger, counterLegTopology.cardLedgers)
      : tmpl
    let guarded = bound
    if (
      settlementLedger &&
      [bound.debit_account, bound.credit_account, ...(bound.line_pattern ?? []).map((entry) => entry.account)]
        .some((a) => twins.has(a))
    ) {
      const rewrite = (a: string): string => (twins.has(a) ? settlementLedger : a)
      guarded = {
        ...bound,
        debit_account: rewrite(bound.debit_account),
        credit_account: rewrite(bound.credit_account),
        line_pattern: bound.line_pattern
          ? bound.line_pattern.map((entry) => ({ ...entry, account: rewrite(entry.account) }))
          : bound.line_pattern,
      }
      if (guarded.debit_account === settlementLedger && guarded.credit_account === settlementLedger) {
        return null
      }
    }

    const remaining = [
      guarded.debit_account,
      guarded.credit_account,
      ...(guarded.line_pattern ?? []).map((entry) => entry.account),
    ].filter(isCashLedger)
    const orphanHit = remaining.some(
      (a) => a !== settlementLedger && counterLegTopology!.orphaned.has(a),
    )
    return orphanHit ? null : guarded
  }

  // The ledger a kronor row settles on, read only for a learned transfer
  // between two own accounts: both legs are a bank's, so the row's own ledger
  // says which is the other one. A row in another currency is left as it is:
  // its exchange difference is a person's to book.
  const ownLedgerOf = async (tmpl: CategorizationTemplate, tx: Transaction): Promise<string | undefined> => {
    if (!isCashLedger(tmpl.debit_account) || !isCashLedger(tmpl.credit_account) || !isKronorCurrency(tx.currency)) return undefined
    if (tx.cash_account_id) return counterLegTopology?.contextFor(tx.cash_account_id).settlementLedger ?? undefined
    return resolveSettlementAccount(supabase, companyId, null, log)
  }

  for (const tx of transactions) {
    const cpMatch = counterpartyMatches.get(tx.id)
    if (!cpMatch) continue
    const template = await guardLearnedTemplate(cpMatch.template, tx)
    if (!template) continue
    // Read off the stored template, as the booking reads it: money in from a
    // counterpart learned as a cost is shown as the refund it books as.
    const directionMismatch = contradictsLearnedDirection(cpMatch.template, tx.amount)
    proposals[tx.id] = [
      buildCounterpartySuggestion(template, cpMatch.confidence, { directionMismatch, amount: tx.amount, amountSek: resolveSekAmountOrNull(tx.amount, tx.amount_sek, tx.currency, tx.exchange_rate), entityType, vatRegistered, ownLedger: await ownLedgerOf(template, tx), bookingMoment }),
      ...(proposals[tx.id] || []),
    ]
  }

  // A learned pair that books reverse charge in the EU-service default asks,
  // unless its cost account or the company's posted bookings of the
  // counterparty confirm that box (reverse_charge_box_unconfirmed,
  // ./reverse-charge-box-evidence.ts).
  await markUnconfirmedReverseChargeBoxes(supabase, companyId, transactions, proposals)

  // How the company last booked the counterparty, for the rows no
  // counterparty rule matches (active or switched off) and no rule of the
  // company's own proposes for: first on the row, never a rule. One read for
  // all of them; best effort, like the reads.
  let precedent_lines: Record<string, PrecedentLines> | undefined
  if (readsPrecedents && switchedOffRules) {
    const unruled = byHabit.filter(
      (tx) => !switchedOffRules.has(tx.id) && !(proposals[tx.id] ?? []).some((p) => p.source === 'rule' && p.rule_own),
    )
    const open = precedentOn ? unruled.filter((tx) => !counterpartyMatches.has(tx.id)) : []
    const lineRows = linesOn ? unruled.filter((tx) => !clearings.has(tx.id) && !isManagedPaymentsRow(tx)) : []
    const toRead = [...new Map([...open, ...lineRows].map((tx) => [tx.id, tx])).values()]
    const precedents =
      toRead.length > 0
        ? await loadBookingPrecedents(supabase, companyId, toRead, undefined, ownOcr).catch((err: unknown) => {
            log.warn('booking precedents read failed; the list stands without them', {
              companyId,
              error: err instanceof Error ? err.message : String(err),
            })
            return new Map<string, PrecedentBooking[]>()
          })
        : new Map<string, PrecedentBooking[]>()
    for (const tx of open) {
      const precedent = precedentProposal(tx, precedents.get(tx.id) ?? [], entityType)
      if (precedent) proposals[tx.id] = [precedent, ...(proposals[tx.id] ?? [])]
    }
    if (linesOn) {
      const lines =
        precedents.size > 0
          ? await loadPrecedentLines(supabase, companyId, lineRows, precedents, log).catch((err: unknown) => {
              log.warn('precedent lines read failed; the list stands without them', {
                companyId,
                error: err instanceof Error ? err.message : String(err),
              })
              return new Map<string, PrecedentLines>()
            })
          : new Map<string, PrecedentLines>()
      // Lines a booking review rule matches are booked from the row's own
      // review: bulk booking refuses them, in its dry run too.
      for (const tx of lineRows) {
        const replay = lines.get(tx.id)
        if (!replay) continue
        const learned = counterpartyMatches.get(tx.id)?.template
        if (learned && (proposals[tx.id] ?? []).some((p) => p.source === 'counterparty') && pairStatesPurchase(tx, learned, replay)) {
          lines.delete(tx.id)
          continue
        }
        if (blockRules.length === 0) continue
        const asLines = replay.lines.map((l) => ({ account_number: l.account, debit_amount: l.debit, credit_amount: l.credit }))
        if ((await matchBookingOfRows(supabase, companyId, [tx], asLines, blockRules)).length > 0) lines.delete(tx.id)
      }
      precedent_lines = Object.fromEntries(lines)

      const transferRows = lineRows.filter((tx) => !counterpartyMatches.has(tx.id))
      const transfers =
        precedents.size > 0
          ? await loadPrecedentTransfers(supabase, companyId, transferRows, precedents, log).catch((err: unknown) => {
              log.warn('precedent transfers read failed; the list stands without them', {
                companyId,
                error: err instanceof Error ? err.message : String(err),
              })
              return new Map<string, BookingProposal>()
            })
          : new Map<string, BookingProposal>()
      for (const [txId, transfer] of transfers) proposals[txId] = [transfer, ...(proposals[txId] ?? [])]
    }
  }

  // The assistant's stored reads (the ten-minute cron, or an earlier
  // open): a fresh one with an account joins the row's proposals, and the
  // read itself goes along so the review opens with it.
  if (storedReads) {
    const reads = storedReads
    for (const tx of transactions) {
      const read = reads.get(tx.id)
      if (!read || !ASSISTANT_READS.isFresh(read, tx)) continue
      assistant_reads[tx.id] = read
      const s = ASSISTANT_READS.proposal(read, tx, entityType)
      if (s) {
        proposals[tx.id] = mergeAssistantSuggestion(
          proposals[tx.id] ?? [],
          unreadRuleRows.has(tx.id) ? { ...s, replaces_learned_rule: true } : s,
        )
      }
      const cpMatch = counterpartyMatches.get(tx.id)
      if (cpMatch) proposals[tx.id] = contestCounterpart(proposals[tx.id] ?? [], cpMatch, read, memoryAccounts.get(tx.id)?.account)
      proposals[tx.id] = disputeReverseChargeBox(proposals[tx.id] ?? [], read)
    }
  }

  // The account the company's saved facts name: ahead of the assistant and
  // the catalog, unless a rule, a learned counterpart or a precedent of the
  // company's own already books it.
  for (const tx of transactions) {
    const memory = memoryAccounts.get(tx.id)
    if (memory) proposals[tx.id] = leadWithMemory(proposals[tx.id] ?? [], memory, () => memoryProposal(tx, memory, entityType, vatRegistered))
  }

  for (const [txId, transfer] of ownTransfers) {
    if (clearingKnows(txId, transfer, clearings)) continue
    proposals[txId] = leadWithOwnTransfer(proposals[txId] ?? [], transfer)
  }

  for (const tx of transactions) {
    proposals[tx.id] = leadWithSkattekonto(proposals[tx.id] ?? [], tx, { inBooks: skattekontoInBooks, ownOcr: ownOcr ?? null })
  }

  // A move between two of the company's own accounts, named by the
  // counterparty IBAN: ahead of what the text looks like, behind a clearing.
  const ownAccountTransfers = await loadOwnAccountTransfers(supabase, companyId, transactions, log).catch((err: unknown) => {
    log.warn('own-account transfers read failed; the list stands without them', { companyId, error: err instanceof Error ? err.message : String(err) })
    return new Map<string, BookingProposal>()
  })
  // A row the two-row pairing above already proposes as a transfer keeps that
  // one; the IBAN reads the rows it withholds (an underlag on the row, the
  // other leg not fetched or already booked).
  for (const [txId, transfer] of ownAccountTransfers) {
    if (proposals[txId]?.some((p) => p.source === 'transfer')) continue
    proposals[txId] = leadWithOwnAccount(proposals[txId] ?? [], transfer)
  }

  for (const [txId, clearing] of clearings) {
    proposals[txId] = leadWithClearing(proposals[txId] ?? [], clearing)
  }

  if (blockRules.length > 0) {
    for (const tx of transactions) {
      proposals[tx.id] = markBlockedProposals(proposals[tx.id] ?? [], tx, blockRules)
    }
  }

  // A row of a sale Stripe made as the seller (Managed Payments): Stripe has
  // handled the end customer's moms, and how the company books the row is not
  // decided here, so every proposal above would be a guess (a card fee, a sale
  // by the buyer's country). The person, or the agent, decides.
  for (const tx of transactions) {
    if (isManagedPaymentsRow(tx)) proposals[tx.id] = []
  }

  // The extra row of a salary, an invoice or an utlägg that left the account
  // twice, which Att göra tells of (lib/worklist/paid-twice.ts): booked as one
  // more of them, the payment counts twice.
  const paid_twice = rowsPaidTwice.filter((id) => proposals[id])
  for (const id of paid_twice) proposals[id] = []

  return {
    proposals,
    assistant_reads,
    direct_booking,
    ...(precedent_lines ? { precedent_lines } : {}),
    ...(paid_twice.length > 0 ? { paid_twice } : {}),
  }
}

/**
 * Whether an earlier verifikat's lines only say what the row's learned pair
 * says better: the pair remembers its reverse-charge box, which is how the
 * counterparty was last booked whatever the amount, and the lines are a
 * purchase on one cost account beside its basis pair. They repeat the pair at
 * best and name an older box at worst, so the pair stands alone.
 */
function pairStatesPurchase(tx: Pick<Transaction, 'amount'>, learned: CategorizationTemplate, replay: PrecedentLines): boolean {
  return (
    tx.amount < 0 &&
    learnedReverseChargeKind(learned) !== null &&
    carriesBasisPair(replay.lines) &&
    businessAccountOfLines(replay.lines, [replay.bank_account]) !== null
  )
}

/** Money a clearing proposal knows, on either row, is no transfer. */
function clearingKnows(txId: string, transfer: BookingProposal, clearings: ReadonlyMap<string, BookingProposal>): boolean {
  return clearings.has(txId) || clearings.has(transfer.transfer_pair?.transaction_id ?? '')
}

/**
 * The transfer between two of the company's own accounts that each open row
 * among `transactionIds` is one side of, as proposeForTransactions proposes
 * it, without asking the other sources: for a reader that needs only this
 * answer, Kvittojakten's worklist (lib/receipt-hunt/agent-worklist.ts), which
 * then tells an agent to book the row as a transfer instead of searching the
 * mail for a receipt that does not exist. A row that is no longer open is
 * not asked about. Throws on a failed read of the rows, the transfers or a
 * clearing check (strict, on either row): an unchecked pair is no answer.
 */
export async function proposeOwnTransfers(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
): Promise<Map<string, OwnTransferPair>> {
  const out = new Map<string, OwnTransferPair>()
  if (transactionIds.length === 0) return out
  const read = await readInSlices<Transaction>([...new Set(transactionIds)], (slice) =>
    supabase.from('open_bank_rows').select('*').eq('company_id', companyId).in('id', slice),
  )
  if (read.error) throw new Error(`open rows read failed: ${read.error.message}`)
  if (read.data.length === 0) return out
  let topologyRead: Promise<CounterLegTopology | null> | undefined
  const readTopology = () => (topologyRead ??= loadCounterLegTopology(supabase, companyId))
  const clearingsOf = (rows: readonly Transaction[]) =>
    proposeClearings(supabase, companyId, rows, CLEARING_PROPOSERS, log, { strict: true })
  const [clearings, transfers] = await Promise.all([
    clearingsOf(read.data),
    loadOwnTransferProposals(supabase, companyId, read.data, { readTopology, clearingsOf }),
  ])
  for (const [txId, transfer] of transfers) {
    if (transfer.transfer_pair && !clearingKnows(txId, transfer, clearings)) out.set(txId, transfer.transfer_pair)
  }
  return out
}

/**
 * A clearing proposal (lib/transactions/clearing-proposals.ts) leads the
 * row's list: the money is already booked onto the clearing account, so a
 * learned counterpart, the catalog, a saved fact or the assistant booking it
 * as revenue would count it twice. Those are taken off the row; the others
 * stay below it for the picker, and the picker's search still finds every
 * template and account.
 */
export function leadWithClearing(list: BookingProposal[], clearing: BookingProposal): BookingProposal[] {
  return [clearing, ...list.filter((p) => p.template_id !== clearing.template_id && !booksRevenue(p))]
}

/** The company's own sources: they lead the row, and the saved memory goes after them. */
function isCompanyOwn(p: BookingProposal): boolean {
  return p.source === 'rule' || p.source === 'counterparty' || p.source === 'precedent' || p.source === 'clearing' || p.source === 'own_account'
}

/**
 * Where the account the company's saved facts name goes among the row's
 * proposals (./memory-account.ts): after the company's own rule, learned
 * counterpart or precedent, ahead of the assistant and the catalog's guess.
 * One of the company's own that already books the account leads as it is,
 * and nothing is added. The catalog's own entry of the template the memory
 * proposal books through is taken off: it is the same booking.
 */
export function leadWithMemory(
  list: BookingProposal[],
  memory: Pick<MemoryAccount, 'account'>,
  proposal: () => BookingProposal,
): BookingProposal[] {
  if (list.some((p) => isCompanyOwn(p) && !p.contested && slateAccount(p) === memory.account)) return list
  const lead = proposal()
  const rest = list.filter((p) => !(p.source === 'catalog' && p.template_id === lead.template_id))
  const at = rest.findIndex((p) => !isCompanyOwn(p))
  return at === -1 ? [...rest, lead] : [...rest.slice(0, at), lead, ...rest.slice(at)]
}

/**
 * Where the assistant's suggestion sits among the row's others: a rule, a
 * counterpart and the company's own earlier booking come first, then the
 * assistant when it is at least likely, then the catalog's keyword matches,
 * then an unsure assistant last.
 */
export function mergeAssistantSuggestion(list: BookingProposal[], s: BookingProposal): BookingProposal[] {
  const rest = list.filter((x) => x.source !== 'assistant')
  if (s.confidence < ASSISTANT_LIKELY) return [...rest, s]
  const firstCatalog = rest.findIndex((x) => x.source !== 'rule' && x.source !== 'counterparty' && x.source !== 'precedent')
  if (firstCatalog === -1) return [...rest, s]
  return [...rest.slice(0, firstCatalog), s, ...rest.slice(firstCatalog)]
}

/** The catalog template that books a bank line on the skattekonto (Insättning skattekonto, 1630). */
const SKATTEKONTO_DEPOSIT_TEMPLATE_ID = 'financial_tax_account'

/**
 * A payment to Skatteverket (isSkatteverketPayment, which takes `ownOcr`) leads with the booking on
 * the skattekonto, whatever the keywords, a learned counterpart or the
 * assistant ranked first: the bank line only ever touches the skattekonto
 * account, and the taxes it pays are booked from the skattekontoutdrag
 * (swedish-daily-bookkeeping, references/skattekonto-and-owner.md §1.1).
 * Before, the catalog ranked 2510 above 1630 and any learned template above
 * both, so one mistaken booking (5890 with 25 % moms) became the row's
 * proposal (crm#1275).
 *
 * A rule of the company's own that books there keeps the lead, with its
 * auto-booking; otherwise the catalog template does, which always goes to a
 * review. The other proposals stay below it for the picker. The template
 * names 1630; the booking puts it on the company's skattekonto account (2012
 * for an enskild firma that runs it there), as buildCategorizeMapping does
 * for every template on 1630.
 *
 * A company that keeps its skattekonto outside the books (inBooks false,
 * lib/company/skattekonto-in-books.ts) gets no skattekonto lead, and a
 * catalog proposal of the template is taken off: the payment is moms or the
 * owner's own tax, and the person booking it says which.
 */
export function leadWithSkattekonto(
  list: BookingProposal[],
  tx: Transaction,
  options: { inBooks?: boolean; ownOcr: string | null },
): BookingProposal[] {
  if (!isSkatteverketPayment(tx, options.ownOcr)) return list
  if (options.inBooks === false) {
    return list.filter((p) => !(p.source === 'catalog' && p.template_id === SKATTEKONTO_DEPOSIT_TEMPLATE_ID))
  }
  const own = list.find((p) => p.source === 'rule' && p.template_id === SKATTEKONTO_DEPOSIT_TEMPLATE_ID)
  const template = getTemplateById(SKATTEKONTO_DEPOSIT_TEMPLATE_ID)
  const lead = own ?? (template ? proposalFromTemplate(template, 'catalog', template.auto_match_confidence) : undefined)
  if (!lead) return list
  return [lead, ...list.filter((p) => p !== lead && p.template_id !== SKATTEKONTO_DEPOSIT_TEMPLATE_ID)]
}

/**
 * A learned-counterpart match is weak when the row does not carry the
 * counterpart's own name (the token and fuzzy tiers), or when the company
 * has booked that counterpart fewer times than it takes to call it a habit.
 * A rule the person set to book on its own, matched by name, is an
 * instruction and never weak.
 */
function isWeakCounterpartMatch(match: Pick<CounterpartyTemplateMatch, 'matchMethod' | 'template'>): boolean {
  if (match.matchMethod === 'token_subset' || match.matchMethod === 'fuzzy') return true
  if (match.template.mode === 'auto') return false
  return match.template.occurrence_count < COUNTERPART_SEEN_FOR_DIRECT
}

/**
 * The stored read as a check on the counterpart match, never a replacement
 * for it. When the match is weak and the read had that very counterpart on
 * its slate (so it saw the company's history for it) and still booked the
 * row on another account, the two disagree and neither is the row's
 * recommendation: the match is marked contested, which rowProposal and
 * booksWithoutReview honour, and stays in the list for the picker, the
 * review and an agent. A read that found nothing, or never saw the
 * counterpart, contests nothing. Nor is a match contested whose account the
 * company's saved memory names for the row (memoryAccount,
 * ./memory-account.ts): the company has said where it goes.
 */
export function contestCounterpart(
  list: BookingProposal[],
  match: Pick<CounterpartyTemplateMatch, 'matchMethod' | 'template'>,
  read: Pick<AssistantRead, 'account' | 'candidates'>,
  memoryAccount?: string | null,
): BookingProposal[] {
  if (!read.account || !isWeakCounterpartMatch(match)) return list
  return list.map((p) => {
    if (p.source !== 'counterparty') return p
    const account = slateAccount(p)
    if (memoryAccount && account === memoryAccount) return p
    const sawIt = read.candidates.some((c) => c.source === 'counterparty_template' && c.account === account)
    return sawIt && read.account !== account ? { ...p, contested: true } : p
  })
}

/**
 * The stored read as a check on the reverse-charge box (accounted#37). When
 * the read says which box the purchase belongs in (ruta 21, a service from
 * another EU country, or ruta 22, one from outside the EU: the model's answer
 * to where the seller is) and a proposal books another, the proposal carries
 * the read's box (read_reverse_charge_kind). It stays the row's
 * recommendation, but booksWithoutReview never books it from the row, and
 * the review opens on the read's box with the proposal's one click away.
 * The box depends on which company invoices, which is on the invoice: a
 * counterpart learned as one pair repeats the box it was last booked in, or
 * the EU-service default when it learned none, and a catalog keyword names a
 * vendor, not the company that bills. A read that names no box (none asked,
 * or a reverse charge taken from a candidate's history) disputes nothing.
 * Nor does a read that places the seller in another EU country dispute a
 * remembered ruta 20: it cannot tell goods from services (readFitsBox), and
 * the person has.
 *
 * A proposal that books the purchase with Swedish ingående moms (2641) where
 * the read names a box disputes the same way (crm#1498): a learned
 * counterpart or a catalog keyword booked Google Ads and ChatGPT with
 * Swedish moms from the row while the read had placed the seller abroad. A
 * seller abroad charges Swedish moms only when registered for it here, and
 * that is on the invoice, so the person sees both and picks. A proposal that
 * books neither (no moms, a non-registered company's exempt booking) is left
 * alone.
 */
export function disputeReverseChargeBox(
  list: BookingProposal[],
  read: Pick<AssistantRead, 'vat_treatment' | 'reverse_charge_kind'>,
): BookingProposal[] {
  const readKind = read.vat_treatment === 'reverse_charge' ? read.reverse_charge_kind : null
  if (!readKind) return list
  return list.map((p) => {
    if (p.source === 'assistant' || p.source === 'manual') return p
    if (p.remembered_reverse_charge_kind && readFitsBox(readKind, p.remembered_reverse_charge_kind)) return p
    const boxes = reverseChargeBoxesOf(p)
    const disputed = boxes.length > 0 ? boxes.some((k) => k !== readKind) : booksSwedishInputVat(p)
    return disputed ? { ...p, read_reverse_charge_kind: readKind } : p
  })
}
