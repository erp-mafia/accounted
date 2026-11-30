/**
 * Whether the company's books run its skattekonto at all.
 *
 * An enskild firma shares the owner's skattekonto: the owner's salary tax,
 * slutlig skatt, skattereduktioner and interest land on it next to the firm's
 * moms. The firm either runs that account in the books (1630, or 2012 in eget
 * kapital: lib/skatteverket/skattekonto-account.ts) or keeps it outside and books only its
 * own payments to and from Skatteverket from the bank. With it outside:
 *   - no synced skattekonto row is open work (Att bokföra, Att göra, Hem,
 *     the Transaktioner inbox), and nothing is booked, matched or linked from
 *     a row; the sync still runs, so the saldo and the deadlines stay;
 *   - the skattekonto reconciliation is not offered;
 *   - a bank template that books the skattekonto account suggests nothing:
 *     a payment to Skatteverket is moms or the owner's own tax, and only the
 *     person booking it knows which.
 *
 * The stored choice is company_settings.skattekonto_in_books (migration
 * 20261130200000). It is honoured only for a form whose profile allows it
 * (skattekontoMayStayOutsideBooks); every other company runs it in the books
 * whatever is stored. Every reader that asks "does the skattekonto belong in
 * the books" asks here (scripts/checks/one-definition/skattekonto-in-books.mjs).
 *
 * Client-safe: the async reader only takes a client as an argument.
 */
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { legalFormProfile, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { codedRefusal } from '@/lib/errors/refusal'
import type { EntityType } from '@/types'

/** Whether this legal form may keep its skattekonto outside the books. */
export function skattekontoMayStayOutsideBooks(entityType: EntityType): boolean {
  return legalFormProfile(entityType).bookkeeping.skattekontoMayStayOutsideBooks === true
}

/**
 * The pure rule: in the books unless the form allows otherwise and the
 * company chose it (stored false). Anything else stored, or nothing, is in.
 */
export function skattekontoInBooksFor(entityType: EntityType, stored: unknown): boolean {
  return !(stored === false && skattekontoMayStayOutsideBooks(entityType))
}

/**
 * PostgREST answers 42703 for a column it does not know: only in the window
 * between a deploy and its migration, when every company still runs the
 * skattekonto in the books, so that is the answer, not an error.
 */
function isMissingColumn(error: { code?: string | null } | null): boolean {
  return error?.code === '42703' || error?.code === 'PGRST204'
}

/**
 * Whether the company runs its skattekonto in the books. Throws when it
 * cannot be read; a caller that must answer anyway treats a failure as "in
 * the books", the behaviour every company had before the choice existed.
 */
export async function readSkattekontoInBooks(supabase: SupabaseDataClient, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('entity_type, skattekonto_in_books')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    if (isMissingColumn(error)) return true
    throw new Error(`Kunde inte läsa om skattekontot förs i bokföringen: ${error.message}`)
  }
  const row = data as { entity_type: string | null; skattekonto_in_books: boolean | null } | null
  if (!row || row.skattekonto_in_books !== false) return true
  return skattekontoInBooksFor(await resolveCompanyEntityType(supabase, companyId, row.entity_type), false)
}

/** readSkattekontoInBooks, answering "in the books" when it cannot be read. */
export async function readSkattekontoInBooksOrDefault(
  supabase: SupabaseDataClient,
  companyId: string,
  onError?: (err: unknown) => void,
): Promise<boolean> {
  try {
    return await readSkattekontoInBooks(supabase, companyId)
  } catch (err) {
    onError?.(err)
    return true
  }
}

/** The refusal every booking, matching and linking door gives (structured-errors.ts). */
export function skattekontoNotInBooksRefusal(): Error {
  return codedRefusal(
    'SKATTEKONTO_NOT_IN_BOOKS',
    'This company keeps its skattekonto outside the books, so events on it are not booked, matched or linked. Book the payments to and from Skatteverket from the bank.',
  )
}

/**
 * Refuse (skattekontoNotInBooksRefusal) when the company keeps its
 * skattekonto outside the books. A failed read does not refuse: the company
 * then books as every company did before the choice existed.
 */
export async function assertSkattekontoInBooks(supabase: SupabaseDataClient, companyId: string): Promise<void> {
  if (!(await readSkattekontoInBooksOrDefault(supabase, companyId))) throw skattekontoNotInBooksRefusal()
}

/** Whether an error is the refusal above, for a door that maps errors by code. */
export function isSkattekontoNotInBooksRefusal(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'SKATTEKONTO_NOT_IN_BOOKS'
}
