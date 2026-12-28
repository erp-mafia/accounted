/**
 * A proposal approved before the proposal it needs.
 *
 * An agent stages the steps of one job in sequence: a new kostnadsställe,
 * then the lines tagged with it. A person approving from the top of the
 * queue (newest first by default) meets the second step first. A refusal
 * closes a proposal, so the step had to be staged again although nothing was
 * wrong with it: it was only early.
 *
 * The rule: when everything a refused proposal misses is what other waiting
 * proposals create, the proposal goes back to 'pending' and the answer names
 * the ones to approve first. If any part of it is made by no waiting
 * proposal, approving in another order cannot help, and the refusal stands.
 *
 * What one proposal can name before it exists is a dimension value, by its
 * code: staging takes a code outside the register while the company has
 * dimensions switched off. A customer, supplier, article or document is
 * named by the id its creation gives it, so it exists when the next proposal
 * is staged; an account or a fiscal year that is missing is refused at
 * staging, and a missing account keeps the approval pending already
 * (ACCOUNTS_NOT_IN_CHART).
 *
 * Only for a refusal made before any write.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DimensionValidationIssue } from '@/lib/bookkeeping/dimension-errors'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { operationNumberField, operationNumberOf } from './operation-number'

export const APPROVE_FIRST_CODE = 'PENDING_OPERATION_APPROVE_FIRST' as const

/** A dimension value no register row has: the SIE dimension number and the code. */
export interface MissingDimensionValue {
  sieDimNo: string
  code: string
}

/** A waiting proposal that creates something the refused one needs. */
interface CreatingProposal {
  operation_id: string
  operation_number?: number
  title: string
  creates: { sie_dim_no: string; code: string }
}

/** The refusal's answer: the executor result that hands the proposal back to 'pending'. */
export interface ApproveFirstRefusal {
  error: string
  errorCode: typeof APPROVE_FIRST_CODE
  status: 409
  returnToPending: true
  data: { approve_first: CreatingProposal[]; message_en: string }
}

const keyOf = (value: MissingDimensionValue) => `${value.sieDimNo}\u0000${value.code}`

/**
 * The values a booking's refusal misses, or null when it was also refused
 * for something no new value can fix (an archived value or dimension, an
 * unknown dimension).
 */
export function valuesMissingIn(issues: readonly DimensionValidationIssue[]): MissingDimensionValue[] | null {
  if (issues.length === 0) return null
  const missing: MissingDimensionValue[] = []
  for (const issue of issues) {
    if (issue.reason !== 'unknown_value' || issue.code === null) return null
    missing.push({ sieDimNo: issue.sie_dim_no, code: issue.code })
  }
  return missing
}

/**
 * Of the pairs a retag asks for, those the register has no row for. An
 * archived value has a row: it is reactivated, never created again. Throws
 * on a failed read.
 */
export async function unregisteredValues(
  supabase: SupabaseClient,
  companyId: string,
  bag: Readonly<Record<string, string>>,
): Promise<MissingDimensionValue[]> {
  const wanted = Object.entries(bag)
    .filter(([, code]) => code.trim() !== '')
    .map(([sieDimNo, code]) => ({ sieDimNo, code }))
  if (wanted.length === 0) return []
  // At most one row per (dimension, code), and a bag names a handful.
  const { data, error } = await supabase
    .from('dimension_values')
    .select('code, dimension:dimensions!inner(sie_dim_no)')
    .eq('company_id', companyId)
    .in('code', [...new Set(wanted.map((value) => value.code))])
  if (error) throw dbError(error)
  const registered = new Set(
    ((data ?? []) as unknown as Array<{ code: string; dimension: { sie_dim_no: number } }>).map((row) =>
      keyOf({ sieDimNo: String(row.dimension.sie_dim_no), code: row.code }),
    ),
  )
  return wanted.filter((value) => !registered.has(keyOf(value)))
}

/**
 * The refusal that names the proposals to approve first, or null when a
 * missing value is created by none that waits. One being approved right now
 * ('committing') counts: a moment later the same approval goes through.
 * Throws on a failed read.
 */
export async function approveFirstRefusal(
  supabase: SupabaseClient,
  companyId: string,
  missing: readonly MissingDimensionValue[],
): Promise<ApproveFirstRefusal | null> {
  if (missing.length === 0) return null
  type Row = { id: string; title: string; params: unknown; preview_data: unknown; operation_number?: unknown }
  const waiting = await fetchAllRows<Row>(({ from, to }) =>
    supabase
      .from('pending_operations')
      .select('id, title, params, preview_data, operation_number')
      .eq('company_id', companyId)
      .eq('operation_type', 'create_dimension_value')
      .in('status', ['pending', 'committing'])
      .order('id', { ascending: true })
      .range(from, to),
  )

  const creators = new Map<string, Row>()
  for (const row of waiting) {
    const params = (row.params ?? {}) as { sie_dim_no?: unknown; code?: unknown }
    const key = keyOf({ sieDimNo: String(params.sie_dim_no ?? ''), code: String(params.code ?? '').trim() })
    if (!creators.has(key)) creators.set(key, row)
  }

  const first: CreatingProposal[] = []
  const namesSv: string[] = []
  const namesEn: string[] = []
  for (const value of new Map(missing.map((entry) => [keyOf(entry), entry])).values()) {
    const row = creators.get(keyOf(value))
    if (!row) return null
    first.push({
      operation_id: row.id,
      ...operationNumberField(row),
      title: row.title,
      creates: { sie_dim_no: value.sieDimNo, code: value.code },
    })
    const number = operationNumberOf(row)
    const dimensionName = (row.preview_data as { dimension_name?: unknown } | null)?.dimension_name
    const where = typeof dimensionName === 'string' && dimensionName ? dimensionName : `dimension ${value.sieDimNo}`
    namesSv.push(`${number === null ? 'förslaget' : `förslag ${number}`} som skapar ${value.code} (${where})`)
    namesEn.push(`${number === null ? 'the proposal' : `proposal ${number}`} that creates ${value.code} (${where})`)
  }

  return {
    // One sentence: the app drops a sentence that holds a word with an
    // underscore (approval-refusal.ts), and a code may hold one. With the
    // English beside it the app then gives this one uncut (refusal-answer.ts).
    error: `Förslaget väntar fortfarande: godkänn först ${joined(namesSv, 'och')}, och sedan det här.`,
    errorCode: APPROVE_FIRST_CODE,
    status: 409,
    returnToPending: true,
    data: {
      approve_first: first,
      message_en: `The proposal is still waiting: approve ${joined(namesEn, 'and')} first, then this one.`,
    },
  }
}

function joined(names: readonly string[], and: string): string {
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} ${and} ${names[names.length - 1]}`
}
