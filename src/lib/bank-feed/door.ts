/**
 * Who may read their bank through Open Payments from this installation.
 *
 * Three questions, asked at every door that offers or starts a connection (the
 * banks to choose from, a link, a consent):
 *
 *   1. Does the installation reach the account information provider at all?
 *      A connector key (lib/bank-feed/connect.ts): the Connect adapter on
 *      hosted and self-hosted alike.
 *   2. Is the company let in? OPENPAYMENTS_READING_COMPANY_IDS is the pilot
 *      switch and, unlike the payments one, it is OFF when unset or empty:
 *      Enable Banking stays the bank feed until an operator lists a company. A
 *      comma-separated list of company ids opens the door for exactly those
 *      companies, whatever their plan; `*` opens it for every company on a
 *      paid plan (CAPABILITY.bank_sync, the paid key of the bank services):
 *      a Stripe subscription, including a card entered during the trial, or
 *      an operator grant. The seeded 30-day trial counts only when
 *      OPENPAYMENTS_READING_TRIALS=true; the cron stops reading once the
 *      trial grant has expired. An enabled `open_payments_reading` row in
 *      company_features (lib/company-features) admits a company the way a
 *      place on the list does.
 *      Read on every call so a redeploy with a new value needs no restart.
 *      On a self-hosted installation without Enable Banking credentials of
 *      its own, an unset switch means `*`: its connector key reads banks
 *      through Open Payments only (the service does not offer the Enable
 *      Banking proxy to it, lib/connect/instance/upstreams.ts), so there is
 *      no other feed to wait for. The key's grants decide which companies
 *      get in (the companies on the key); a list still narrows it. An
 *      installation that runs Enable Banking on its own credentials keeps
 *      the switch off until its operator sets it: own credentials are never
 *      moved aside by a default.
 *   3. Is it a sandbox company? Its books are made up: no real bank is read
 *      into them, whatever its plan or its place on the list.
 *
 * Polling, signing again, choosing its accounts, syncing and disconnecting a
 * connection that already exists never ask here: a consent a company signed
 * must stay followable and removable after it leaves the pilot, so those paths
 * take the adapter from getBankFeedConnect() directly.
 */

import { companyFeatureInTable, companyFeatureOn, envCompanyRollout } from '@/lib/company-features/rollout'
import { hasCapabilityOrThrow, type CapabilityGrantOptions } from '@/lib/entitlements/has-capability'
import { hasOwnEnableBankingCredentials } from '@/lib/entitlements/own-credentials'
import { flagEnabled, isSelfHosted } from '@/lib/env/public-flags'
import { CAPABILITY } from '@/lib/entitlements/keys'
import type { OperationContext } from '@/lib/operations/types'
import { isSandboxCompanyOrThrow } from '@/lib/sandbox/guard'
import { getBankFeedConnect, type BankFeedConnect } from './connect'

/** The environment as a plain map: process.env, or a test's object. */
export type BankFeedEnv = Readonly<Record<string, string | undefined>>

/** Why a company cannot read its bank through Open Payments right now. */
export type BankFeedUnavailableReason = 'no_connector' | 'not_in_pilot' | 'subscription' | 'sandbox'

export type BankFeedDoor =
  | { ok: true; connect: BankFeedConnect }
  | { ok: false; reason: BankFeedUnavailableReason }

/** The pilot switch, parsed: null = off, 'all' = every company on a paid plan, or the listed company ids (lowercased). */
export type BankFeedPilot = null | 'all' | ReadonlySet<string>

export function bankFeedPilot(env: BankFeedEnv = process.env): BankFeedPilot {
  const rollout = envCompanyRollout('open_payments_reading', env)
  if (rollout === 'all') return 'all'
  if (rollout.length) return new Set(rollout)
  // Unset: off on hosted (Enable Banking stays the feed until an operator
  // opens the door) and on a self-hosted installation that runs Enable
  // Banking on its own credentials (its feed is not moved aside by a
  // default); on for a self-hosted installation without them, which has no
  // other feed through its connector key.
  return selfHostedWithoutOwnBankFeed(env) ? 'all' : null
}

/** The names own Enable Banking credentials go by (lib/entitlements/own-credentials.ts). */
const OWN_ENABLE_BANKING_ENV = ['ENABLE_BANKING_PRIVATE_KEY_PRODUCTION', 'ENABLE_BANKING_PRIVATE_KEY', 'ENABLE_BANKING_APP_ID_PRODUCTION', 'ENABLE_BANKING_APP_ID'] as const

function selfHostedWithoutOwnBankFeed(env: BankFeedEnv): boolean {
  // The process environment is read through the two homes of these rules; a
  // test's own map is read by the same names.
  if (env === process.env) return isSelfHosted() && !hasOwnEnableBankingCredentials()
  return flagEnabled(env.NEXT_PUBLIC_SELF_HOSTED) && !OWN_ENABLE_BANKING_ENV.some((name) => Boolean(env[name]))
}

/** Paid grants only: the seeded trial left out. */
export const PAID_GRANTS_ONLY: CapabilityGrantOptions = { excludeTrial: true }

export const READING_TRIALS_ENV = 'OPENPAYMENTS_READING_TRIALS'

/** Which grants open the door under `*`: paid ones, and the seeded trial too once OPENPAYMENTS_READING_TRIALS=true. */
export function startingGrants(env: BankFeedEnv = process.env): CapabilityGrantOptions {
  return env[READING_TRIALS_ENV]?.trim() === 'true' ? {} : PAID_GRANTS_ONLY
}

/**
 * The adapter for a company that may read its bank through Open Payments, or
 * the reason it may not. Throws when the sandbox flag or the company's plan
 * cannot be read: a guess would close a real company's link for good
 * (lib/clients/connect-link).
 */
export async function openBankFeedDoor(ctx: Pick<OperationContext, 'supabase' | 'companyId'>): Promise<BankFeedDoor> {
  const connect = getBankFeedConnect()
  if (!connect) return { ok: false, reason: 'no_connector' }
  const pilot = bankFeedPilotAdmits(ctx.companyId)
  if (pilot === 'no') return { ok: false, reason: 'not_in_pilot' }
  // Before the plan, so a demo visitor is refused, never upsold.
  if (await isSandboxCompanyOrThrow(ctx.supabase, ctx.companyId)) return { ok: false, reason: 'sandbox' }
  if (pilot === 'yes' || (await hasCapabilityOrThrow(ctx.supabase, ctx.companyId, CAPABILITY.bank_sync, startingGrants()))) return { ok: true, connect }
  return { ok: false, reason: 'subscription' }
}

/**
 * Whether a company may connect a bank the coverage list holds back
 * (lib/bank-feed/bank-coverage.ts) through Open Payments anyway:
 * OPENPAYMENTS_UNCOVERED_PILOT_COMPANY_IDS, comma-separated company ids, off
 * when unset. A fix at such a bank is proven with a company that has nothing
 * to lose before the bank comes off the list for everyone (Svea's consent,
 * 2026-10-26: the one company whose Svea feed is already gone).
 * The list has no "every company" value; an enabled
 * `open_payments_uncovered_banks` row in company_features
 * (lib/company-features) admits the company too.
 */
export function reachesUncoveredBanks(companyId: string, env: BankFeedEnv = process.env): boolean {
  return companyFeatureOn('open_payments_uncovered_banks', companyId, env)
}

/**
 * The pilot's answer for a company without the plan check: the cron asks the
 * capability for a whole batch at once (getCompanyIdsWithCapability) and
 * combines it with this. A caller deciding who may START a connection passes
 * startingGrants() to that batch read, like the door; the cron following a
 * consent that already exists counts the trial too, and stops when no grant
 * is left.
 */
export function bankFeedPilotAdmits(companyId: string, env: BankFeedEnv = process.env): 'yes' | 'no' | 'with_capability' {
  if (companyFeatureInTable('open_payments_reading', companyId)) return 'yes'
  const pilot = bankFeedPilot(env)
  if (!pilot) return 'no'
  if (pilot === 'all') return 'with_capability'
  return pilot.has(companyId.toLowerCase()) ? 'yes' : 'no'
}
