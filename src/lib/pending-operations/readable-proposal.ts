/**
 * A stored proposal as the caller may read it: the one place every door that
 * answers a proposal to a key goes through.
 *
 * A payroll proposal holds pay, hours and why somebody is away, in its
 * title, its preview, its result and the reasons written on it. A key reads
 * that with payroll:read, as it reads the employees and the payroll runs. A
 * key without it is told that the proposal is there: its number, type,
 * status, risk and dates, who staged it, the fixed words of its title, and
 * one line that names the scope the rest takes.
 *
 * A proposal is a payroll one when the tool that stages it takes
 * payroll:write (TOOL_SCOPE_MAP), so a new payroll tool is covered by its
 * scope. mcp-server/__tests__/permission-doors.test.ts holds every tool to
 * that.
 *
 * The filing of an arbetsgivardeklaration is not one (its tool takes
 * skatteverket:write), but its preview states the pay it declares: the
 * preview alone takes payroll:read (previewAsReadBy).
 *
 * No key scopes means a person in the app, or the app's own chat, which runs
 * as the person: their role decides what they see, and nothing is cut.
 *
 * Every v1 route loads this (./view.ts), so it does not import the operations.
 */
import { scopeSatisfied, TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { readTitleMessage, type StagedTitleValue } from './staged-title'
import { operationTypeFromToolName } from './tool-name'

/** The scopes of the asking key; none for a person in the app. */
export type KeyScopes = readonly string[] | null | undefined

/** The payroll tools whose proposals are not named after the tool. */
const STAGED_AS: Readonly<Record<string, string>> = {
  gnubok_close_vacation_year: 'vacation_year_close',
  gnubok_prepare_salary_payments: 'prepare_salary_payment_orders',
}

const PAYROLL_PROPOSALS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_SCOPE_MAP)
    .filter(([, scope]) => scope === 'payroll:write')
    .map(([tool]) => STAGED_AS[tool] ?? operationTypeFromToolName(tool)),
)

/** Said where a payroll proposal's content would be. */
export const PAYROLL_PROPOSAL_WITHHELD =
  'This is a payroll proposal: what it does, why, and its result are read with the payroll:read scope.'

/** Said where a refused approval would say why in its own words. */
export const PAYROLL_REFUSAL_WITHHELD =
  'The approval did not go through. This is a payroll proposal: why is read with the payroll:read scope, or in Accounted.'

const WITHHELD = { withheld: PAYROLL_PROPOSAL_WITHHELD } as const

/** Staged with skatteverket:write, with the pay that is declared in the preview. */
const PAY_IN_PREVIEW: ReadonlySet<string> = new Set(['submit_agi'])

/** Said where such a preview would be. */
export const DECLARED_PAY_WITHHELD = 'The pay, tax and fees this declares are read with the payroll:read scope.'

/** What a payroll proposal is called when its title has no words of its own. */
const PAYROLL_PROPOSAL_TITLE = 'Löneförslag'

/** Is a proposal of this type staged by a payroll tool? */
export function isPayrollProposal(operationType: string | null | undefined): boolean {
  return PAYROLL_PROPOSALS.has(operationType ?? '')
}

const readsPayroll = (keyScopes: KeyScopes): boolean => !keyScopes || scopeSatisfied(keyScopes, 'payroll:read')

/** May a caller with these scopes read what a proposal of this type holds? */
export function readsProposal(keyScopes: KeyScopes, operationType: string | null | undefined): boolean {
  return !isPayrollProposal(operationType) || readsPayroll(keyScopes)
}

/** The preview of such a proposal as the caller may read it, stored or as its staging answers it. */
export function previewAsReadBy<Preview>(
  keyScopes: KeyScopes,
  operationType: string | null | undefined,
  preview: Preview,
): Preview | { withheld: string } {
  if (!preview || !PAY_IN_PREVIEW.has(operationType ?? '') || readsPayroll(keyScopes)) return preview
  return { withheld: DECLARED_PAY_WITHHELD }
}

/** The first value of a title that is data: a clause of fixed words is not. */
function firstValue(values: readonly StagedTitleValue[] = []): string | undefined {
  for (const value of values) {
    const text = typeof value === 'string' ? value : 'key' in value ? firstValue(value.values) : value.sv
    if (text !== undefined) return text
  }
  return undefined
}

/**
 * A title as far as its own words go, up to its first value: "Sätt månadens
 * lön: …". A title staged without its message, or one whose value is not
 * found in it, has no words that are known to be fixed.
 */
function fixedWords(title: unknown, rawMessage: unknown): string {
  const message = readTitleMessage(rawMessage)
  if (typeof title !== 'string' || !message) return PAYROLL_PROPOSAL_TITLE
  const value = firstValue(message.values)
  if (value === undefined) return title
  const words = title.slice(0, Math.max(0, title.indexOf(value))).replace(/[\s("]+$/, '')
  return words ? `${words} …` : PAYROLL_PROPOSAL_TITLE
}

/** The columns that say that a proposal is there, and nothing of what it holds. */
const TOLD_TO_EVERY_READER: ReadonlySet<string> = new Set([
  'id',
  'company_id',
  'operation_number',
  'batch_id',
  'operation_type',
  'status',
  'risk_level',
  'rejection_category',
  'actor_type',
  'actor_id',
  'actor_label',
  'user_id',
  'trace_id',
  'created_at',
  'resolved_at',
])

/** A pending_operations row as a door selects it, with the columns this reads. */
interface StoredProposal {
  operation_type: string | null
  /** The title's message: read here, never answered. */
  title_i18n?: unknown
}

/**
 * The row as the caller may read it, with the columns it came with. What a
 * key may not read is null, apart from the title (its fixed words) and the
 * preview and result (one line that says which scope they take). A column
 * nobody has listed as told to every reader is null too.
 */
export function proposalAsReadBy<Row extends StoredProposal>(keyScopes: KeyScopes, row: Row): Omit<Row, 'title_i18n'> {
  const { title_i18n: titleMessage, ...proposal } = row
  if (readsProposal(keyScopes, row.operation_type)) {
    if (!('preview_data' in proposal)) return proposal
    return { ...proposal, preview_data: previewAsReadBy(keyScopes, row.operation_type, proposal.preview_data) }
  }
  const told = Object.entries(proposal).map(([column, value]): [string, unknown] => {
    if (TOLD_TO_EVERY_READER.has(column)) return [column, value]
    if (column === 'title') return [column, fixedWords(value, titleMessage)]
    return [column, value && (column === 'preview_data' || column === 'result_data') ? WITHHELD : null]
  })
  return Object.fromEntries(told) as Omit<Row, 'title_i18n'>
}

/** What an approval's answer says of where the proposal landed, by codes and ids. */
const OUTCOME_FIELDS = [
  'status',
  'operation_id',
  'operation_type',
  'risk_level',
  'company_id',
  'company_name',
  'error_code',
  'auto_rejected',
  'operation_status',
  'idempotency_replay',
]

/**
 * The answer of an approval as the caller may read it: of a payroll proposal,
 * a key without payroll:read is told where it landed, and that there is more
 * to read. Why it was refused is told by its code, in the registry's words.
 */
export function approvalAsReadBy(
  keyScopes: KeyScopes,
  operationType: string | null | undefined,
  answer: Record<string, unknown>,
): Record<string, unknown> {
  if (readsProposal(keyScopes, operationType)) return answer
  return {
    ...Object.fromEntries(Object.entries(answer).filter(([field]) => OUTCOME_FIELDS.includes(field))),
    ...(answer.data ? { data: WITHHELD } : {}),
    ...(answer.warning ? { warning: PAYROLL_PROPOSAL_WITHHELD } : {}),
    ...(answer.error ? { error: getErrorEntry(String(answer.error_code))?.message_sv ?? PAYROLL_REFUSAL_WITHHELD } : {}),
  }
}

/**
 * A decision receipt as the caller may read it: the agent's reason on it is
 * the staged proposal's own, so it is read as the proposal is. A proposal
 * that is no longer there may have been a payroll one.
 */
export function receiptAsReadBy<Receipt extends { agent_reason: string | null; proposed_by: { operation_type: string } | null }>(
  keyScopes: KeyScopes,
  receipt: Receipt,
): Receipt {
  const reads = receipt.proposed_by ? readsProposal(keyScopes, receipt.proposed_by.operation_type) : readsPayroll(keyScopes)
  return reads ? receipt : { ...receipt, agent_reason: null }
}
