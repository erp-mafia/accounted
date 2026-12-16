import { z } from 'zod'
import { accountNumberSchema, saneIsoDateSchema } from '@/lib/invariants/zod'
import { storedPayoutsAccount } from './payouts-account'
import type { PaymentFeedAccountRow } from './types'

/**
 * What a person chooses for a payment feed connection, stored in
 * payment_feed_connections.settings:
 *
 * - per balance the provider keeps (an entry of the connection's accounts, by
 *   its ref): the cash account its rows land on, and the first day to read.
 *   A balance without a cash account is not read;
 * - for payouts: the first day to read, and the account they clear when the
 *   sales do not wait on the default one (payouts-account.ts).
 *
 * A first day that is not set is the day the connection was made. A balance
 * names no account number: its cash account carries the ledger account.
 */

const accountRefSchema = z.string().trim().min(1).max(128)

export const paymentFeedAccountSettingSchema = z.object({
  ref: accountRefSchema,
  cash_account_id: z.string().uuid().nullable(),
  sync_from: saneIsoDateSchema.nullable(),
})
export type PaymentFeedAccountSetting = z.infer<typeof paymentFeedAccountSettingSchema>

export interface PaymentFeedSettings {
  /** One entry per balance of the connection, in the connection's order. */
  accounts: PaymentFeedAccountSetting[]
  payouts_from: string | null
  /** The account payouts clear; null is the default one. */
  payouts_account: string | null
}

/** What a caller may send to change settings: any subset; an account entry changes only the keys it names. */
export const paymentFeedSettingsPatchSchema = z
  .object({
    accounts: z
      .array(
        z
          .object({
            ref: accountRefSchema,
            cash_account_id: z.string().uuid().nullable().optional(),
            sync_from: saneIsoDateSchema.nullable().optional(),
          })
          .strict(),
      )
      .max(100),
    payouts_from: saneIsoDateSchema.nullable(),
    payouts_account: accountNumberSchema.nullable(),
  })
  .partial()
  .strict()
export type PaymentFeedSettingsPatch = z.infer<typeof paymentFeedSettingsPatchSchema>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The stored settings as one entry per balance of the connection. A stored
 * value that no longer validates (an older shape, a hand edit) reads as not
 * set, and an entry for a balance the connection does not list is left out.
 */
export function resolvePaymentFeedSettings(stored: unknown, accounts: readonly PaymentFeedAccountRow[]): PaymentFeedSettings {
  const source = isRecord(stored) ? stored : {}
  const entries = Array.isArray(source.accounts) ? source.accounts : []
  const byRef = new Map<string, Record<string, unknown>>()
  for (const entry of entries) {
    if (isRecord(entry) && typeof entry.ref === 'string') byRef.set(entry.ref, entry)
  }
  const uuid = paymentFeedAccountSettingSchema.shape.cash_account_id
  return {
    accounts: accounts.map((account) => {
      const entry = byRef.get(account.ref)
      const cashAccount = uuid.safeParse(entry?.cash_account_id ?? null)
      const syncFrom = saneIsoDateSchema.safeParse(entry?.sync_from)
      return {
        ref: account.ref,
        cash_account_id: cashAccount.success ? cashAccount.data : null,
        sync_from: syncFrom.success ? syncFrom.data : null,
      }
    }),
    payouts_from: saneIsoDateSchema.safeParse(source.payouts_from).success ? (source.payouts_from as string) : null,
    payouts_account: storedPayoutsAccount(source),
  }
}

/** Apply a validated patch on top of the resolved settings. An entry for a balance the connection does not list changes nothing. */
export function applyPaymentFeedSettingsPatch(current: PaymentFeedSettings, patch: PaymentFeedSettingsPatch): PaymentFeedSettings {
  const changes = new Map((patch.accounts ?? []).map((entry) => [entry.ref, entry]))
  return {
    accounts: current.accounts.map((account) => {
      const change = changes.get(account.ref)
      if (!change) return account
      return {
        ref: account.ref,
        cash_account_id: change.cash_account_id !== undefined ? change.cash_account_id : account.cash_account_id,
        sync_from: change.sync_from !== undefined ? change.sync_from : account.sync_from,
      }
    }),
    payouts_from: patch.payouts_from !== undefined ? patch.payouts_from : current.payouts_from,
    payouts_account: patch.payouts_account !== undefined ? patch.payouts_account : current.payouts_account,
  }
}

/** The refs a patch names that the connection does not list. */
export function unknownAccountRefs(patch: PaymentFeedSettingsPatch, accounts: readonly PaymentFeedAccountRow[]): string[] {
  const known = new Set(accounts.map((a) => a.ref))
  return [...new Set((patch.accounts ?? []).map((entry) => entry.ref).filter((ref) => !known.has(ref)))]
}
