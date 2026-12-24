import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { isShareSaleAnswer, SHARE_SALE_ANSWERS, type ShareSaleAnswer } from './share-sale-answers'
import { INK2_UPPLYSNING_PAIRS, type Ink2Upplysning } from './upplysning-boxes'

/**
 * What an aktiebolag or ekonomisk förening states for its INK2 that the books
 * cannot show, stored in ink2_declaration_inputs (one row per company and
 * räkenskapsår) as Skatteverket field codes. The table's CHECK holds the
 * shape; which codes may be entered is held here.
 *
 * The first inputs are the upplysningar om årsredovisningen (SFL 31 kap.
 * 9 §), each a pair of boxes of which at most one is ticked ("Får ej
 * förekomma om 8041 finns med", INK2S field table): the årsredovisning was
 * prepared with an uppdragstagare, 8040 (ja) or 8041 (nej), and it has been
 * föremål för revision, 8044 (ja) or 8045 (nej). Both are the company's own
 * answers; the product prefills revision from the årsredovisning's auditor
 * data for the user to confirm, and never files a default.
 */

const FIELD_CODE = /^\d{4}$/

const MAX_AMOUNT = 999_999_999_999

type Ink2InputRule =
  | { kind: 'box'; twin: string }
  /** Whole kronor within the field's value set (Vardeforrad: Numeriskt_A any sign, Numeriskt_B not negative). */
  | { kind: 'amount'; min: number; max: number; /** Said when the amount is above max, for a ceiling the law sets. */ above?: string }

/** The codes a user may enter: a box with its exclusive twin, or an amount and its range. */
export const INK2_INPUT_CODES = {
  '8040': { kind: 'box', twin: '8041' },
  '8041': { kind: 'box', twin: '8040' },
  '8044': { kind: 'box', twin: '8045' },
  '8045': { kind: 'box', twin: '8044' },
  // 4.17 and 4.18 värdeminskningsavdrag på byggnader and markanläggningar, Numeriskt_A.
  '8020': { kind: 'amount', min: -MAX_AMOUNT, max: MAX_AMOUNT },
  '8021': { kind: 'amount', min: -MAX_AMOUNT, max: MAX_AMOUNT },
  // 4.20 Lån från aktieägare (fysisk person), Numeriskt_B.
  '8026': { kind: 'amount', min: 0, max: MAX_AMOUNT },
  // 4.21 Pensionskostnader, Numeriskt_A.
  '8022': { kind: 'amount', min: -MAX_AMOUNT, max: MAX_AMOUNT },
  // 4.7 e Kapitalvinst för beskattningsåret and 4.7 f Kapitalförlust som ska
  // dras av, Numeriskt_B: confirmed when a share sale is taxed (./share-sales).
  '7658': { kind: 'amount', min: 0, max: MAX_AMOUNT },
  '7757': { kind: 'amount', min: 0, max: MAX_AMOUNT },
  // 1.16 Underlag för skattereduktion gåva (INK2, 2026P4 on, Numeriskt_10):
  // "Underlaget får uppgå till högst 800 000 kronor för ett kalenderår."
  '1581': {
    kind: 'amount',
    min: 0,
    max: 800_000,
    above: 'Underlaget för skattereduktion för gåva får uppgå till högst 800 000 kronor för ett kalenderår.',
  },
} as const satisfies Record<string, Ink2InputRule>

export type Ink2InputCode = keyof typeof INK2_INPUT_CODES

/** A pair's answer in saved field values: true (ja box), false (nej box) or null. */
export function upplysningAnswer(fieldValues: Record<string, unknown>, upplysning: Ink2Upplysning): boolean | null {
  const { yes, no } = INK2_UPPLYSNING_PAIRS[upplysning]
  if (fieldValues[yes] === true) return true
  if (fieldValues[no] === true) return false
  return null
}

export type Ink2FieldValues = Partial<Record<Ink2InputCode, true | number>>

export interface Ink2DeclarationInputs {
  fieldValues: Ink2FieldValues
  /**
   * Per code confirmed for certain bookings, those bookings: the figure's
   * `basis` when it was confirmed (ink2_declaration_inputs.confirmed_against).
   */
  confirmedAgainst: Readonly<Record<string, string>>
  /**
   * What each share sale sold, by the verifikat's journal entry id
   * (ink2_declaration_inputs.share_sales, INK2S 4.7 and 4.8 a/c).
   */
  shareSales: Readonly<Record<string, ShareSaleAnswer>>
}

export const EMPTY_INK2_INPUTS: Ink2DeclarationInputs = { fieldValues: {}, confirmedAgainst: {}, shareSales: {} }

export const Ink2InputsBodySchema = z
  .object({
    // The codes to set, and null for a code to clear; codes left out keep their saved value.
    field_values: z
      .record(
        z.string().regex(FIELD_CODE, 'Fältkoden ska vara fyra siffror.'),
        z.union([z.literal(true), z.number().int(), z.null()]),
      )
      .optional(),
    // The `basis` the declaration gives a figure, sent back with the amount confirmed for it.
    confirmed_against: z
      .record(z.string().regex(FIELD_CODE, 'Fältkoden ska vara fyra siffror.'), z.string().max(100))
      .optional(),
    // What a share sale sold, by the verifikat's journal entry id, and null to
    // clear an answer; sales left out keep their saved answer.
    share_sales: z
      .record(z.string().uuid('Försäljningen anges med verifikatets id.'), z.union([z.enum(SHARE_SALE_ANSWERS), z.null()]))
      .optional(),
  })
  .strict()
  .refine((body) => body.field_values !== undefined || body.share_sales !== undefined, {
    message: 'Ange field_values eller share_sales.',
  })

export type Ink2InputsBody = z.infer<typeof Ink2InputsBodySchema>

export interface Ink2InputIssue {
  code: string
  message: string
}

/** One entry of a patch: the code is one a user may enter, a box is ticked, an amount is in range, or null clears it. */
function entryIssue(code: string, value: true | number | null): Ink2InputIssue | null {
  const input = (INK2_INPUT_CODES as Record<string, Ink2InputRule>)[code]
  if (!input) return { code, message: `Fältkod ${code} fylls inte i här.` }
  if (value === null) return null
  if (input.kind === 'amount') {
    if (typeof value === 'number' && Number.isInteger(value) && value >= input.min && value <= input.max) return null
    if ('above' in input && input.above && typeof value === 'number' && Number.isInteger(value) && value > input.max) {
      return { code, message: input.above }
    }
    return {
      code,
      message: input.min < 0 ? `Fältkod ${code} tar ett belopp i hela kronor.` : `Fältkod ${code} tar ett belopp i hela kronor som inte är negativt.`,
    }
  }
  return value === true ? null : { code, message: `Fältkod ${code} är en kryssruta.` }
}

/** A patch's entries, each on its own; the pairs are checked on the result (validateInk2Inputs). */
export function validateInk2InputsPatch(patch: Record<string, true | number | null>): Ink2InputIssue[] {
  return Object.entries(patch).flatMap(([code, value]) => entryIssue(code, value) ?? [])
}

/** Field-level rules: the code is one a user may enter, a box is ticked, and at most one of a pair. */
export function validateInk2Inputs(values: Record<string, true | number>): Ink2InputIssue[] {
  const issues: Ink2InputIssue[] = []
  for (const [code, value] of Object.entries(values)) {
    const issue = entryIssue(code, value)
    if (issue) {
      issues.push(issue)
      continue
    }
    const input = (INK2_INPUT_CODES as Record<string, Ink2InputRule>)[code]
    if (input.kind === 'box' && values[input.twin] !== undefined && code > input.twin) {
      issues.push({ code, message: `Fältkod ${input.twin} och ${code} kan inte båda vara ikryssade.` })
    }
  }
  return issues
}

/**
 * The answer to whether the årsbokslut or årsredovisning was prepared with an
 * uppdragstagare: true (8040), false (8041) or null when not answered.
 */
export function preparedWithUppdragstagare(inputs: Pick<Ink2DeclarationInputs, 'fieldValues'>): boolean | null {
  return upplysningAnswer(inputs.fieldValues, 'uppdragstagare')
}

/** The answer to whether the årsredovisning has been föremål för revision: true (8044), false (8045) or null. */
export function auditedAnswer(inputs: Pick<Ink2DeclarationInputs, 'fieldValues'>): boolean | null {
  return upplysningAnswer(inputs.fieldValues, 'revision')
}

/** The saved answers per share sale; an answer this version does not know is left out. */
function parseShareSales(value: unknown): Record<string, ShareSaleAnswer> {
  const answers: Record<string, ShareSaleAnswer> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return answers
  for (const [entryId, answer] of Object.entries(value as Record<string, unknown>)) {
    if (isShareSaleAnswer(answer)) answers[entryId] = answer
  }
  return answers
}

function parseConfirmedAgainst(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value).filter(([, basis]) => typeof basis === 'string'))
}

interface InputsRow {
  field_values: unknown
  confirmed_against?: unknown
  share_sales?: unknown
}

function parseRow(row: InputsRow | null): Ink2DeclarationInputs {
  if (!row) return EMPTY_INK2_INPUTS
  const fieldValues: Ink2FieldValues = {}
  if (row.field_values && typeof row.field_values === 'object') {
    for (const [code, value] of Object.entries(row.field_values as Record<string, unknown>)) {
      if (code in INK2_INPUT_CODES && (value === true || typeof value === 'number')) {
        fieldValues[code as Ink2InputCode] = value
      }
    }
  }
  return { fieldValues, confirmedAgainst: parseConfirmedAgainst(row.confirmed_against), shareSales: parseShareSales(row.share_sales) }
}

/**
 * Every well-formed stored value, known code or not: a patch keeps a code
 * this version does not know (written by a newer one) instead of dropping it.
 */
function storedValues(row: { field_values: unknown } | null): Record<string, true | number> {
  const values: Record<string, true | number> = {}
  if (!row || !row.field_values || typeof row.field_values !== 'object') return values
  for (const [code, value] of Object.entries(row.field_values as Record<string, unknown>)) {
    if (value === true || typeof value === 'number') values[code] = value
  }
  return values
}

/** Postgres and PostgREST codes for a table that is not there yet: code ships before its migration. */
const MISSING_TABLE = new Set(['42P01', 'PGRST205', '42703'])

/** Postgres's code for a column that is not there yet. */
const MISSING_COLUMN = '42703'

/** What to read, tried in order while the newest columns are not there yet: confirmed_against (20261224023000), share_sales (20261214113917). */
const COLUMN_SETS = ['field_values, share_sales, confirmed_against', 'field_values, share_sales', 'field_values'] as const

/** The company's inputs for the räkenskapsår; the empty set when nothing is saved yet. */
export async function loadInk2Inputs(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<Ink2DeclarationInputs> {
  const read = (columns: string) =>
    supabase
      .from('ink2_declaration_inputs')
      .select(columns)
      .eq('company_id', companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
      .maybeSingle()
  // Before a newer column reaches the database the older ones still read.
  let { data, error } = await read(COLUMN_SETS[0])
  for (const columns of COLUMN_SETS.slice(1)) {
    if (error?.code !== MISSING_COLUMN) break
    ;({ data, error } = await read(columns))
  }
  if (error) {
    if (error.code && MISSING_TABLE.has(error.code)) return EMPTY_INK2_INPUTS
    throw new Error(`Failed to load INK2 inputs: ${error.message}`)
  }
  return parseRow(data as InputsRow | null)
}

/** The saved values with `patch` applied: a value sets its code, null clears it, the rest stay. */
export function applyInk2InputsPatch<V extends string | number | true>(
  saved: Readonly<Record<string, V>>,
  patch: Readonly<Record<string, V | null>>,
): Record<string, V> {
  const next: Record<string, V> = { ...saved }
  for (const [code, value] of Object.entries(patch)) {
    if (value === null) delete next[code]
    else next[code] = value
  }
  return next
}

/** How often a patch is re-read and re-applied when another write lands between its read and its write. */
const PATCH_ATTEMPTS = 3

export type Ink2InputsPatchResult =
  | { ok: true; inputs: Ink2DeclarationInputs }
  | { ok: false; reason: 'invalid'; issues: Ink2InputIssue[] }
  | { ok: false; reason: 'conflict' }
  /** An answer about a share sale, or an amount with its basis, before the column for it reaches the database. */
  | { ok: false; reason: 'not_ready' }

/** The saved answers with `patch` applied: an answer sets its sale, null clears it, the rest stay. */
export function applyShareSalesPatch(
  saved: Readonly<Record<string, ShareSaleAnswer>>,
  patch: Readonly<Record<string, ShareSaleAnswer | null>>,
): Record<string, ShareSaleAnswer> {
  const next: Record<string, ShareSaleAnswer> = { ...saved }
  for (const [entryId, answer] of Object.entries(patch)) {
    // The column keys a verifikat by its id as Postgres writes a uuid: lower case.
    const key = entryId.toLowerCase()
    if (answer === null) delete next[key]
    else next[key] = answer
  }
  return next
}

/**
 * Apply `patch` (field codes) and `shareSalesPatch` (answers per share sale)
 * to the räkenskapsår's inputs, in the caller's name. The codes and sales a
 * caller leaves out keep their value, so the year-end card and the INK2 page
 * each write only their own. The write is conditional on the row read
 * (updated_at, or no row yet), so a write that landed in between is re-read
 * and the patch applied again, never overwritten from a stale copy. The rules
 * are checked on the result: at most one box of a pair. A code's stored
 * basis follows the code: `confirmedAgainst` sets it, and a code set or
 * cleared without one drops it. The other inputs save before share_sales and
 * confirmed_against reach the database; an answer about a sale and an amount
 * with its basis are refused until then.
 */
export async function patchInk2Inputs(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  userId: string,
  patch: Readonly<Record<string, true | number | null>>,
  shareSalesPatch: Readonly<Record<string, ShareSaleAnswer | null>> = {},
  confirmedAgainst: Readonly<Record<string, string>> = {},
): Promise<Ink2InputsPatchResult> {
  const answersSales = Object.keys(shareSalesPatch).length > 0
  const givesBasis = Object.keys(confirmedAgainst).length > 0
  const againstPatch = Object.fromEntries(Object.keys(patch).map((code) => [code, confirmedAgainst[code] ?? null]))
  let columnSet = 0
  for (let attempt = 0; attempt < PATCH_ATTEMPTS; attempt++) {
    const readRow = () =>
      supabase
        .from('ink2_declaration_inputs')
        .select(`${COLUMN_SETS[columnSet]}, updated_at`)
        .eq('company_id', companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .maybeSingle()
    let { data: row, error: readError } = await readRow()
    while (readError?.code === MISSING_COLUMN && columnSet < COLUMN_SETS.length - 1) {
      columnSet += 1
      ;({ data: row, error: readError } = await readRow())
    }
    if (readError) throw new Error(`Failed to load INK2 inputs: ${readError.message}`)
    const columns = COLUMN_SETS[columnSet]
    if (answersSales && !columns.includes('share_sales')) return { ok: false, reason: 'not_ready' }
    if (givesBasis && !columns.includes('confirmed_against')) return { ok: false, reason: 'not_ready' }
    const current = row as (InputsRow & { updated_at: string }) | null
    const next = applyInk2InputsPatch(storedValues(current), patch)
    // The rules hold for the codes this version knows; an unknown stored one rides along.
    const issues = validateInk2Inputs(
      Object.fromEntries(Object.entries(next).filter(([code]) => code in INK2_INPUT_CODES)),
    )
    if (issues.length > 0) return { ok: false, reason: 'invalid', issues }
    const values = {
      field_values: next,
      ...(columns.includes('confirmed_against')
        ? { confirmed_against: applyInk2InputsPatch(parseConfirmedAgainst(current?.confirmed_against), againstPatch) }
        : {}),
      ...(answersSales ? { share_sales: applyShareSalesPatch(parseShareSales(current?.share_sales), shareSalesPatch) } : {}),
    }

    if (!current) {
      const { data, error } = await supabase
        .from('ink2_declaration_inputs')
        .insert({ company_id: companyId, fiscal_period_id: fiscalPeriodId, ...values, updated_by: userId })
        .select(columns)
        .single()
      if (!error) return { ok: true, inputs: parseRow(data as unknown as InputsRow) }
      // Another write created the row first: read it and apply the patch to it.
      if (error.code === '23505') continue
      throw error
    }

    const { data, error } = await supabase
      .from('ink2_declaration_inputs')
      .update({ ...values, updated_by: userId })
      .eq('company_id', companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
      .eq('updated_at', current.updated_at)
      .select(columns)
    if (error) throw error
    const written = (data ?? []) as unknown as InputsRow[]
    if (written.length === 1) return { ok: true, inputs: parseRow(written[0]) }
    // Another write changed the row since it was read: read it again.
  }
  return { ok: false, reason: 'conflict' }
}
