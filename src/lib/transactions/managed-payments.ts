import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import type { Transaction } from '@/types'

/**
 * A row of a sale Stripe made as the seller to the end customer (Stripe
 * Managed Payments): the sale, Stripe's fee, the tax Stripe withheld and
 * pays on itself, and a refund of the sale. Only the Stripe feed marks one
 * (extensions/general/stripe/lib/transaction-sync.ts). Stripe has handled
 * the end customer's moms, and how the company books such a row is not
 * decided in Accounted, so no proposal is made for it (./propose.ts).
 */
export function isManagedPaymentsRow(tx: Pick<Transaction, 'stripe_managed_payments'>): boolean {
  return tx.stripe_managed_payments === true
}

/**
 * Run a transactions read that names stripe_managed_payments, and once more
 * without it when the column is not there yet: the code is live minutes
 * before migration 20261129163917 runs, longer when that run fails. `run`
 * builds the whole query for each case. The rows of the second read get the
 * column's default (false), so every reader sees one shape. Server-only (the
 * missing-column check sits beside node:async_hooks).
 */
export async function readWithManagedPayments<T extends { data: unknown; error: { code?: string } | null }>(
  run: (withManagedPayments: boolean) => PromiseLike<T>,
): Promise<T> {
  const first = await run(true)
  if (!isMissingColumnError(first.error)) return first
  const second = await run(false)
  const withDefault = (row: unknown) =>
    row && typeof row === 'object' ? { stripe_managed_payments: false, ...row } : row
  return {
    ...second,
    data: Array.isArray(second.data) ? second.data.map(withDefault) : withDefault(second.data),
  }
}
