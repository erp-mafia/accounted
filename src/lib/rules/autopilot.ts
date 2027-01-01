/**
 * A counterpart rule booking a bank line on its own (the rules ladder's
 * third step, 'auto'): the autopilot.
 *
 * Three sayings must all hold, in this order, or the line keeps the
 * suggestion it gets today and waits for a person:
 *
 *   1. A person said so: the rule is on 'auto', which only an owner or admin
 *      sets, in the app (PATCH /api/rules/[id]), and only while the rule has
 *      earned it. An agent cannot set it (the operation's modes stop at
 *      propose and paused).
 *   2. The company and the rule's own say, as for a row's one click
 *      (lib/transactions/direct-booking.ts reviewReason): the company's
 *      one-click switch, a rule set to always ask, a rule from an imported
 *      history nobody confirmed here, a booking review rule, and every
 *      reading of the row that opens a review (a contested match, money
 *      against the learned direction, a reverse-charge box the underlag
 *      disputes, moms of no one rate).
 *   3. The evidence on the day (lib/rules/autopilot-gate.ts): the rule's
 *      newest decisions were all booked as it proposed, and this line looks
 *      like them (who it names, direction, and an amount within the limit
 *      chosen for the rule).
 *
 * Then the line is booked through categorizeTransaction exactly as the row's
 * one click books it (review_shown false, so the one-click check runs again
 * on what is on offer), as the system actor with RULE_AUTOPILOT_ACTOR_LABEL:
 * the verifikat says a rule booked it, and the line's link reads
 * system_derived with the rule as its evidence. It is an unattended booking:
 * nobody chose it, so it is no decision on the rule's suggestion and teaches
 * the rule nothing. Every guard of that path holds: a
 * possible duplicate, an open invoice the row may pay, a closed or locked
 * period, a booking review rule (withoutReview). A line dated in a
 * momsperiod whose declaration is filed is never booked here: that question
 * is a person's (filedPeriodOfCategorize). Nor is one that deducts more
 * than half the moms of a personbil's leasing or hire: whether the exceptions
 * hold is a person's to say too (personbilVatOfCategorize). Nor one whose
 * invoice or receipt is on a verifikat already (bookedInvoicesOf). One of
 * these three questions that cannot be answered, by a read that fails or a
 * dry run that gives no lines, leaves the line as well: nobody is there to
 * notice. So does the booking's own duplicate guard when it cannot be read
 * (CategorizeOptions.unattended).
 *
 * Undo is the bank line's own Ångra (a storno through the engine; the row
 * goes back to Att bokföra). A booking on the rule's accounts that is
 * reversed, or corrected to other accounts or moms, with a new verifikat or
 * inside it, takes the rule off 'auto', as a booking that teaches it other
 * accounts does (lib/bookkeeping/counterparty-templates.ts): it proposes
 * until an owner or admin lets it book on its own again.
 *
 * Only rows of a bank connection's sync reach this (ingestTransactions with
 * a bankRoute): a file import or a hand-entered row is someone's own work.
 * RULE_AUTOPILOT=off switches it off for the whole deployment.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { categorizeBodyFor, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { createLogger, type Logger } from '@/lib/logger'
import { bookedInvoicesOf } from '@/lib/operations/booked-invoice-warning'
import { offeredSuggestions } from '@/lib/suggestion-log/classify'
import { snapshotSuggestions } from '@/lib/suggestion-log/record'
import { categorizeBookingLines } from '@/lib/transactions/categorize-booking-lines'
import { categorizeTransaction, type CategorizeInput } from '@/lib/transactions/categorize-core'
import { reviewReason } from '@/lib/transactions/direct-booking'
import { filedPeriodOfCategorize } from '@/lib/transactions/filed-vat-categorize'
import { personbilVatOfCategorize } from '@/lib/transactions/personbil-vat-booking'
import { AUTOPILOT_GATE_VERSION, lineFitsRule, ruleEarnsAutopilot } from './autopilot-gate'
import { RULE_AUTOPILOT_ACTOR_LABEL } from './model'
import { readRuleAmountLimit } from './service'
import { lineCounterparty, readRuleRecentDecisions, type LineTexts } from './track-record'

const moduleLog = createLogger('rules/autopilot')

/** The deployment's switch: on unless RULE_AUTOPILOT is off, 0 or false. */
export function ruleAutopilotEnabled(): boolean {
  const raw = process.env.RULE_AUTOPILOT?.trim().toLowerCase()
  return !(raw === 'off' || raw === '0' || raw === 'false')
}

/**
 * Whether the company has a rule on 'auto' at all, so a sync of a company
 * without one reads nothing more. An unreadable answer is no, and it never
 * throws: the bank sync around it must not fail on it, and nothing books.
 */
export async function companyHasAutoRule(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('categorization_templates')
      .select('id')
      .eq('company_id', companyId)
      .eq('mode', 'auto')
      .eq('is_active', true)
      .limit(1)
    if (error) throw new Error(error.message)
    return (data ?? []).length > 0
  } catch (error) {
    moduleLog.warn('auto rules unreadable; no line books on its own', {
      companyId,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

export type RuleAutopilotOutcome =
  | { booked: true; journalEntryId: string | null; templateId: string }
  | { booked: false; reason: string; templateId?: string }

/** The first suggestion on offer, as the decision log ranks it, when it is a rule on 'auto'. */
function autoRuleOnTop(proposals: BookingProposal[]): (BookingProposal & { booking: { kind: 'counterparty' } }) | null {
  const top = offeredSuggestions(proposals).offered[0]
  if (!top || top.source !== 'counterparty' || top.booking.kind !== 'counterparty' || top.rule_mode !== 'auto') return null
  return top as BookingProposal & { booking: { kind: 'counterparty' } }
}

/**
 * Book one bank line by its rule, when everything above holds. Never throws:
 * a failure is a line that keeps its suggestion.
 */
export async function autoBookByRule(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  tx: { id: string; amount: number } & LineTexts,
  options: { log?: Logger } = {},
): Promise<RuleAutopilotOutcome> {
  const log = (options.log ?? moduleLog).child({ transactionId: tx.id })
  try {
    const snapshot = await snapshotSuggestions(supabase, companyId, [tx.id])
    if (!snapshot.directBooking) return { booked: false, reason: 'no_snapshot' }
    const top = autoRuleOnTop(snapshot.byTransaction.get(tx.id)?.proposals ?? [])
    if (!top) return { booked: false, reason: 'no_auto_rule' }
    const templateId = top.booking.counterparty_template_id

    const asked = reviewReason(top, snapshot.directBooking)
    if (asked) return { booked: false, reason: `review_${asked}`, templateId }

    const decisions = await readRuleRecentDecisions(supabase, companyId, templateId)
    const earned = ruleEarnsAutopilot(decisions, top.template_version ?? null)
    if (!earned.earned) return { booked: false, reason: `not_earned_${earned.reason}`, templateId }
    // A limit that cannot be read is not guessed: the line waits (the catch below).
    const amountLimit = await readRuleAmountLimit(supabase, companyId, templateId)
    const fit = lineFitsRule(decisions, { amount: Number(tx.amount), counterparty: lineCounterparty(tx) }, amountLimit)
    if (!fit.fits) return { booked: false, reason: `line_${fit.reason}`, templateId }

    const input: CategorizeInput = {
      ...categorizeBodyFor(top, { dimensions: top.default_dimensions ?? undefined }),
      review_shown: false,
    }
    const coreOptions = {
      onBooked: 'refuse' as const,
      withoutReview: true as const,
      unattended: { basis: 'system_derived' as const, evidence: { rule_id: top.template_id } },
    }
    // The questions are asked as the booking is made, by the same actor: a sync
    // an API key started has a ceiling of its own, which would refuse their dry
    // run and say nothing about the lines the booking posts.
    const asAutopilot = <T>(run: () => Promise<T>) =>
      runWithActor({ type: 'system', label: RULE_AUTOPILOT_ACTOR_LABEL, userId, withoutReview: true }, run)
    const filedVat = await asAutopilot(() => filedPeriodOfCategorize(supabase, userId, companyId, tx.id, input, { ...coreOptions, log }))
    if (filedVat) return { booked: false, reason: filedVat === 'no_lines' ? 'filed_vat_period_unread' : 'filed_vat_period', templateId }
    const personbilVat = await asAutopilot(() => personbilVatOfCategorize(supabase, userId, companyId, tx.id, input, { ...coreOptions, log }))
    if (personbilVat) return { booked: false, reason: personbilVat === 'no_lines' ? 'personbil_vat_unread' : 'personbil_vat', templateId }
    const lines = async () => {
      const posted = await categorizeBookingLines(supabase, userId, companyId, tx.id, input, { ...coreOptions, log })
      if (!posted) throw new Error('the dry run gave no lines')
      return posted
    }
    const bookedInvoice = await asAutopilot(() => bookedInvoicesOf(supabase, companyId, { transactionIds: [tx.id], lines }))
    if (bookedInvoice.length > 0) return { booked: false, reason: 'invoice_already_booked', templateId }

    const outcome = await asAutopilot(() =>
      categorizeTransaction(supabase, userId, companyId, tx.id, input, { ...coreOptions, suggestionSnapshot: snapshot, log }),
    )
    if (!outcome.ok) return { booked: false, reason: `refused_${outcome.code}`, templateId }
    if (outcome.dryRun) return { booked: false, reason: 'dry_run', templateId }
    log.info('bank line booked by its rule', { templateId, journalEntryId: outcome.booked.journal_entry_id, gate: AUTOPILOT_GATE_VERSION, amountLimit })
    return { booked: true, journalEntryId: outcome.booked.journal_entry_id, templateId }
  } catch (error) {
    log.warn('rule autopilot failed; the line keeps its suggestion', {
      error: error instanceof Error ? error.message : String(error),
    })
    return { booked: false, reason: 'failed' }
  }
}
