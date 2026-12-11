/**
 * The stop at the included amount: before a paid action, whether it may go
 * ahead. While a kind is billed (USAGE_BILLING_KINDS) and what it includes
 * is used up (the month's amount, or for signed documents the company's
 * first in all, documents still out for signature holding their places), the
 * action is refused: with USAGE_SUBSCRIPTION_REQUIRED for
 * a company nobody pays for (paying.ts), USAGE_SUBSCRIPTION_STARTING for one
 * whose subscription waits for its first charge, else with USAGE_LIMIT_REACHED until
 * the company asks for more (requests.ts) and an operator opens the charge for
 * it (a usage_consents row, consent.ts); after that it goes ahead and costs
 * the unit price. A request that waits for us is said in the refusal, with
 * its date. A kind that is not billed is never stopped here: its own rules
 * apply as before.
 *
 * Bank payments have their own stop with a safety ceiling
 * (lib/payments/allowance.ts); this is the gate for the other kinds in
 * USAGE_GATED_KINDS.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationOutcome } from '@/lib/operations/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { currentUsagePeriod } from '@/lib/payments/usage'
import { formatDateLong } from '@/lib/utils'
import { liveAccountKeys, readLiveBankAccounts } from './bank-accounts'
import { consentCovers, readLastOpenedAt, readOpenConsents } from './consent'
import { countCompanyUsage, countCompanyWaitingUsage } from './counters'
import { billedUsageKinds, formatOre, USAGE_GAUGE_KINDS, USAGE_INVOICE_LABELS, USAGE_PRICES, USAGE_UNITS_SV, type UsageKind } from './kinds'
import { openUsageRequestedAt } from './open-request'
import { readCompanyPayerState } from './paying'
import { companyUnitPriceOre } from './peppol-addon'

const log = createLogger('usage/gate')

type Refusal = Extract<OperationOutcome<never>, { ok: false }>

export interface UsageLimitDetails {
  kind: UsageKind
  /** YYYY-MM in Stockholm time. */
  period: string
  /** Used this month; for a kind included once (signed documents), used in all. */
  used: number
  /** What a month includes; for a kind included once, what the company's first units include in all. */
  included: number
  requested: number
  unit_price_ore: number
  /** Documents out for signature holding places (counters.ts countCompanyWaitingUsage); present only when there are any. */
  waiting?: number
  /** When the company asked for more and still waits for us to open it; present only on USAGE_LIMIT_REACHED with an open request. */
  requested_at?: string
}

/**
 * "Månadens 10 skickade e-fakturor som ingår är använda. Fler kostar 2,00 kr
 * st", for a kind included once "De 3 signeringar som ingår är använda. Fler
 * kostar 10,00 kr st" (with documents out for signature "De 3 signeringar
 * som ingår är använda eller upptagna av 2 dokument som väntar på
 * underskrift. ..."), for live bank accounts "De 2 kopplade bankkonton som
 * ingår är använda. Fler kostar 20,00 kr st i månaden", for a kind with
 * none included "Utskick till Kivra kostar 3,00 kr st", and for the Peppol
 * add-on "E-faktura via Peppol, tillägg kostar 49,00 kr i månaden".
 */
function priceSentence(details: UsageLimitDetails): string {
  const price = formatOre(details.unit_price_ore)
  if (details.included <= 0) {
    return `${USAGE_INVOICE_LABELS[details.kind]} kostar ${price} ${USAGE_GAUGE_KINDS.has(details.kind) ? 'i månaden' : 'st'}`
  }
  const units = USAGE_UNITS_SV[details.kind]
  if (USAGE_GAUGE_KINDS.has(details.kind)) return `De ${details.included} ${units} som ingår är använda. Fler kostar ${price} st i månaden`
  if (USAGE_PRICES[details.kind].includedOnce !== undefined) {
    // Only signed documents have units on their way (countCompanyWaitingUsage).
    const taken = details.waiting ? `är använda eller upptagna av ${details.waiting} dokument som väntar på underskrift` : 'är använda'
    return `De ${details.included} ${units} som ingår ${taken}. Fler kostar ${price} st`
  }
  return `Månadens ${details.included} ${units} som ingår är använda. Fler kostar ${price} st`
}

/**
 * With documents out for signature, the way back without paying, said at the
 * end of each refusal as the dialog says it (usage_limit.waiting): empty
 * without any.
 */
function waitingSentence(details: UsageLimitDetails): string {
  return details.waiting ? ' Ett dokument som avböjs, avbryts eller går ut lämnar tillbaka sin plats.' : ''
}

/** The Stockholm day of a timestamp, as a sentence says it. */
function dayOf(timestamp: string, locale: 'sv' | 'en'): string {
  return formatDateLong(todayIsoStockholm(new Date(timestamp)), locale)
}

/**
 * The Swedish refusal at the limit, with the numbers (thrown_message_sv on
 * the code). A company whose request waits is told that, and since when,
 * instead of being told to ask.
 */
export function usageLimitReachedMessage(details: UsageLimitDetails): string {
  if (details.requested_at) {
    return `${priceSentence(details)}. Er förfrågan från ${dayOf(details.requested_at, 'sv')} väntar på att vi öppnar.${waitingSentence(details)}`
  }
  const ask = details.included > 0 ? 'Begär fler' : 'Begär det'
  return `${priceSentence(details)}. ${ask} under Inställningar, Abonnemang, Användning, så öppnar vi.${waitingSentence(details)}`
}

/** The refusal for a company nobody pays for. */
export function usageSubscriptionRequiredMessage(details: UsageLimitDetails): string {
  return `${priceSentence(details)} och kräver ett abonnemang. Starta det under Inställningar, Abonnemang.${waitingSentence(details)}`
}

/** The refusal for a company whose subscription, started during the trial, waits for its first charge (paying.ts). */
export function usageSubscriptionStartingMessage(details: UsageLimitDetails): string {
  return `${priceSentence(details)} och går att begära efter abonnemangets första dragning.${waitingSentence(details)}`
}

/**
 * When the request that waits for us was made, or null when none does. One
 * from before the charge was last opened was answered by it, marked so or
 * not: since then the price was raised or the charge closed. It only words
 * the refusal, so a failed read leaves the plain one.
 */
async function waitingRequestAt(service: SupabaseClient, companyId: string, kind: UsageKind): Promise<string | null> {
  try {
    const openedAt = await readLastOpenedAt(service, companyId, kind)
    return await openUsageRequestedAt(service, companyId, kind, openedAt ?? undefined)
  } catch (err) {
    log.warn('usage request could not be read; the refusal leaves it out', { companyId, kind, reason: (err as { message?: string } | null)?.message ?? String(err) })
    return null
  }
}

/**
 * The refusal for `requested` more units of a kind, or null when they may go
 * ahead. `used` is counted here unless the caller passes it (live bank
 * accounts, which the caller reads around a selection): the month's units,
 * or for a kind included once every unit so far. Units on their way hold
 * their places beside them (countCompanyWaitingUsage). Read before the
 * action and outside it: two actions at the same moment can each see room
 * and pass the included amount by one or two, which the statement then shows
 * as billable only once the charge is open.
 */
export async function usageGateRefusal(
  service: SupabaseClient,
  companyId: string,
  kind: UsageKind,
  options: { requested?: number; used?: number; period?: string; env?: Record<string, string | undefined> } = {},
): Promise<Refusal | null> {
  if (!billedUsageKinds(options.env).has(kind)) return null
  const requested = options.requested ?? 1
  if (requested <= 0) return null
  const price = USAGE_PRICES[kind]
  const once = price.includedOnce !== undefined
  const included = (once ? price.includedOnce : price.includedPerMonth) ?? 0
  const period = options.period ?? currentUsagePeriod()
  const counted =
    options.used ??
    (once
      ? Promise.all([countCompanyUsage(service, companyId, kind, period, { before: true }), countCompanyUsage(service, companyId, kind, period)]).then(
          ([before, month]) => before + month,
        )
      : countCompanyUsage(service, companyId, kind, period))
  const [used, waiting] = await Promise.all([counted, countCompanyWaitingUsage(service, companyId, kind)])
  if (used + waiting + requested <= included) return null
  const unitPrice = await companyUnitPriceOre(service, companyId, kind)
  const details: UsageLimitDetails = { kind, period, used, included, requested, unit_price_ore: unitPrice ?? 0, ...(waiting > 0 ? { waiting } : {}) }
  const payer = await readCompanyPayerState(service, companyId)
  if (!payer.payer && payer.subscriptionStarting) {
    return { ok: false, code: 'USAGE_SUBSCRIPTION_STARTING', details: { ...details }, messageSv: usageSubscriptionStartingMessage(details) }
  }
  if (!payer.payer) {
    return { ok: false, code: 'USAGE_SUBSCRIPTION_REQUIRED', details: { ...details }, messageSv: usageSubscriptionRequiredMessage(details) }
  }
  if (consentCovers((await readOpenConsents(service, companyId)).get(kind), kind, unitPrice)) return null
  const requestedAt = await waitingRequestAt(service, companyId, kind)
  if (!requestedAt) return { ok: false, code: 'USAGE_LIMIT_REACHED', details: { ...details }, messageSv: usageLimitReachedMessage(details) }
  const waitingDetails: UsageLimitDetails = { ...details, requested_at: requestedAt }
  return {
    ok: false,
    code: 'USAGE_LIMIT_REACHED',
    details: { ...waitingDetails },
    messageSv: usageLimitReachedMessage(waitingDetails),
    messageEn: `The included amount is used up. More cost a fee each. Your request from ${dayOf(requestedAt, 'en')} is waiting for us to open it.`,
  }
}

/**
 * The stop for a bank account selection: `accounts` are what the selection
 * will store on connection `connectionId`. Only accounts the selection adds
 * to the company's live ones are requested, so a company already above what
 * is included keeps the accounts it has (they cost the unit price once the
 * charge is open) and saves a reselection of them freely.
 */
export async function bankAccountsSelectionRefusal(
  service: SupabaseClient,
  companyId: string,
  connectionId: string,
  accounts: unknown,
  options: { env?: Record<string, string | undefined> } = {},
): Promise<Refusal | null> {
  if (!billedUsageKinds(options.env).has('bank_account')) return null
  const [all, others] = await Promise.all([
    readLiveBankAccounts(service, companyId),
    readLiveBankAccounts(service, companyId, { exceptConnectionId: connectionId }),
  ])
  const after = new Set([...others, ...liveAccountKeys(accounts, companyId)])
  return usageGateRefusal(service, companyId, 'bank_account', { used: all.size, requested: after.size - all.size, env: options.env })
}
