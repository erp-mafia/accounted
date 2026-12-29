/**
 * The verifikat list's correction fold, as PostgREST reads it: an original
 * that a posted correction replaced leaves the list, and so does the storno
 * of such an original. The correction stands in their place. A storno that
 * nothing corrected stays: it is the only row that carries its voucher
 * number, so hiding it showed a hole in the series (#3149).
 *
 * The list's RPCs state the same rule in SQL, over the same corrections
 * (every year of the company): p_collapse_corrections in
 * list_fiscal_period_entries_with_related and list_verifikat_by_amount. A
 * change here changes all three.
 *
 * The database makes the exclusion inside the list's own request, with the
 * corrections joined to the verifikat they replaced. The list used to read
 * every posted correction first and write the originals' ids into its
 * request, twice: a request's filters travel in its address, so a company
 * with a hundred corrections got an address the gateway refuses, and the
 * list answered 500.
 */

/**
 * The PostgREST filters the fold needs. Any builder that has them fits, and
 * the same builder type comes back (the pattern of applyVerifikatSearch in
 * ./verifikat-search.ts).
 */
interface CorrectionFoldQuery {
  eq(column: string, value: string): CorrectionFoldQuery
  is(column: string, value: null): CorrectionFoldQuery
  or(filters: string): CorrectionFoldQuery
}

/**
 * The joins applyCorrectionFold filters, to append to the query's select:
 * the corrections of a verifikat, and for a storno the original it reverses
 * with that original's corrections. No columns are selected, so the rows
 * carry nothing more.
 *
 * Both are the table joined to itself, where PostgREST reads the direction
 * off the form: `journal_entries!correction_of_id` is the rows that point
 * here, `reverses_id` the row this one points at.
 */
export const CORRECTION_FOLD_JOINS =
  ', corrected_by:journal_entries!correction_of_id()' +
  ', reversed_original:reverses_id(replaced_by:journal_entries!correction_of_id!inner())'

/**
 * Leaves the folded verifikat out of a `journal_entries` query whose select
 * carries CORRECTION_FOLD_JOINS, so its count and its pages are those of the
 * folded list. `<alias>.is.null` is PostgREST's test that a filtered join
 * found no row; inside or() it sits next to an ordinary column.
 */
export function applyCorrectionFold<Q extends { [K in keyof CorrectionFoldQuery]: unknown }>(
  query: Q,
  companyId: string,
): Q {
  let q = query as unknown as CorrectionFoldQuery
  for (const join of ['corrected_by', 'reversed_original.replaced_by']) {
    q = q
      .eq(`${join}.company_id`, companyId)
      .eq(`${join}.source_type`, 'correction')
      .eq(`${join}.status`, 'posted')
  }
  return q
    .is('corrected_by', null)
    .or('source_type.neq.storno,reverses_id.is.null,reversed_original.is.null') as unknown as Q
}
