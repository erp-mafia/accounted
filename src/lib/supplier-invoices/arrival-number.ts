import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The one way a new supplier invoice gets its ankomstnummer.
 *
 * get_next_arrival_number answers the largest number in use plus one and
 * reserves nothing, so two invoices registered at the same moment draw the same
 * number. The unique index lets one of them in and refuses the other. That
 * INSERT failed whole (its triggers with it), so nothing was written and the
 * next number can be drawn and the same row tried again. Only for that index:
 * any other refusal is about the invoice itself and is answered at once.
 */

/** Of invoices registered at once, at least one gets in per round: more than this many rounds is not a race. */
const MAX_DRAWS = 10

interface DbError {
  code?: string
  message: string
}

/** Whether the insert was refused because the ankomstnummer is in use in the company. */
export function isArrivalNumberTaken(error: { code?: string; message?: string } | null | undefined): boolean {
  return error?.code === '23505' && (error.message ?? '').includes('idx_supplier_invoices_company_arrival_number')
}

export type ArrivalNumberInsert<T> =
  /** No number could be drawn: nothing was inserted. Null when the database answered none. */
  | { drawn: false; error: DbError | null }
  /** What the (last) insert answered. */
  | { drawn: true; arrivalNumber: number; data: T | null; error: DbError | null }

/**
 * Draw the company's next ankomstnummer and insert the row `insert` builds for
 * it. `stillRight` is asked before each new try, for a caller whose checks the
 * invoice that took the number may have changed: on false the refusal stands.
 */
export async function insertWithArrivalNumber<T>(
  supabase: SupabaseClient,
  companyId: string,
  insert: (arrivalNumber: number) => PromiseLike<{ data: T | null; error: DbError | null }>,
  stillRight: () => Promise<boolean> = async () => true,
): Promise<ArrivalNumberInsert<T>> {
  for (let draw = 1; ; draw++) {
    const { data: next, error: drawError } = await supabase.rpc('get_next_arrival_number', { p_company_id: companyId })
    if (drawError || next == null) return { drawn: false, error: drawError }
    const arrivalNumber = Number(next)
    const { data, error } = await insert(arrivalNumber)
    if (draw < MAX_DRAWS && isArrivalNumberTaken(error) && (await stillRight())) continue
    return { drawn: true, arrivalNumber, data, error }
  }
}
