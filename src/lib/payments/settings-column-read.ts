/**
 * The company_settings read of a payment file while its newest column may not
 * exist yet. Server only: kept out of lib/payments/nordea.ts and swedbank.ts,
 * which Settings and the shared API schemas import into client bundles, since
 * isMissingColumnError lives beside node:async_hooks.
 */

import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'

/**
 * Read company_settings with `column` (`read`), and when the database does not
 * know the column yet (Vercel may serve main's code before CI has applied its
 * migration) read it once more without it (`readWithoutColumn`) and take the
 * row as having no value there. A company that needs the value is then asked
 * for it, every other company is unaffected. Two literal selects, so the
 * schema guard checks both.
 */
export async function tolerateMissingSettingsColumn<
  R extends { data: unknown; error: { code?: string } | null },
  F extends { data: unknown; error: { code?: string } | null },
>(
  column: 'nordea_agreement_id' | 'swedbank_iso1_agreement_id',
  read: () => PromiseLike<R>,
  readWithoutColumn: () => PromiseLike<F>,
): Promise<R | F> {
  const first = await read()
  if (!isMissingColumnError(first.error)) return first
  const second = await readWithoutColumn()
  const data =
    second.data && typeof second.data === 'object'
      ? { ...(second.data as Record<string, unknown>), [column]: null }
      : second.data
  return { ...second, data }
}
