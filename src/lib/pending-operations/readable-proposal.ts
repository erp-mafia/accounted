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
 * Five more hold somebody's pay and are staged by tools with another scope.
 * They are cut as far as they do:
 * - the filing of an arbetsgivardeklaration (skatteverket:write): its preview
 *   states the pay it declares, and that alone is left out (previewAsReadBy);
 * - an approval of a bank payment to an employee (suppliers:write): who is
 *   paid (lib/payments/orders/readable-payee.ts says what stands there
 *   instead) and what was written on it;
 * - a request that somebody signs such a payment (suppliers:write): told as a
 *   payroll one is, since the page its link opens names who is paid;
 * - a proposal about an employment agreement (companies:write), or a fact
 *   about one (documents:read): told as a payroll one is.
 *
 * No key scopes means a person in the app, or the app's own chat, which runs
 * as the person: their role decides what they see, and nothing is cut.
 *
 * Every v1 route loads this (./view.ts), so it does not import the operations.
 */
import { readsPayroll, TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'
import { EMPLOYMENT } from '@/lib/auth/readable-agreement'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { payeesAsReadBy, paysEmployee } from '@/lib/payments/orders/readable-payee'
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
  'This proposal is about pay: what it does, why, and its result are read with the payroll:read scope.'

/** Said where a refused approval would say why in its own words. */
export const PAYROLL_REFUSAL_WITHHELD =
  'The approval did not go through. This proposal is about pay: why is read with the payroll:read scope, or in Accounted.'

const WITHHELD = { withheld: PAYROLL_PROPOSAL_WITHHELD } as const

/** Staged with skatteverket:write, with the pay that is declared in the preview. */
const PAY_IN_PREVIEW: ReadonlySet<string> = new Set(['submit_agi'])

/** Said where such a preview would be. */
export const DECLARED_PAY_WITHHELD = 'The pay, tax and fees this declares are read with the payroll:read scope.'

/** The approvals of bank payments: what one holds names who is paid, and the second's title too. */
const PAYMENT_APPROVALS: ReadonlySet<string> = new Set(['approve_payment_orders', 'approve_payment_orders_new_payee'])

/**
 * The stagings that answer whoever stages them who is paid, payee by payee:
 * those, and a payroll run prepared as bank payments (payroll:write).
 */
const NAMES_PAYEES: ReadonlySet<string> = new Set([...PAYMENT_APPROVALS, 'prepare_salary_payment_orders'])

/** Asks somebody to sign bank payments: the page its link opens names who is paid, and needs no login. */
const SIGNATURE_REQUEST = 'request_payment_signature'

/** The proposals about an agreement. */
const AGREEMENT_PROPOSALS: ReadonlySet<string> = new Set(['create_agreement', 'update_agreement', 'end_agreement'])

/** Is a proposal of this type staged by a payroll tool? */
export function isPayrollProposal(operationType: string | null | undefined): boolean {
  return PAYROLL_PROPOSALS.has(operationType ?? '')
}

/** A preview as the caller may read it, as its staging, its dry run or a refused preview token answers it. */
export function previewAsReadBy<Preview>(
  keyScopes: KeyScopes,
  operationType: string | null | undefined,
  preview: Preview,
): Preview | { withheld: string } {
  if (preview && PAY_IN_PREVIEW.has(operationType ?? '') && !readsPayroll(keyScopes)) return { withheld: DECLARED_PAY_WITHHELD }
  return proposalPartAsReadBy(keyScopes, operationType, preview)
}

/** What a proposal is called when its title has no words of its own. */
const untitled = (operationType: string | null): string => (isPayrollProposal(operationType) ? 'Löneförslag' : 'Förslag')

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
function fixedWords({ operation_type: operationType }: StoredProposal, title: unknown, rawMessage: unknown): string {
  const message = readTitleMessage(rawMessage)
  if (typeof title !== 'string' || !message) return untitled(operationType)
  const value = firstValue(message.values)
  if (value === undefined) return title
  const words = title.slice(0, Math.max(0, title.indexOf(value))).replace(/[\s("]+$/, '')
  return words ? `${words} …` : untitled(operationType)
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
  preview_data?: unknown
  result_data?: unknown
  /** The title's message: read here, never answered. */
  title_i18n?: unknown
  /**
   * What a door that reads rows without their previews selects beside them
   * (payment_orders:preview_data->payment_orders and
   * agreement_kind:preview_data->>agreement_kind), to tell who a proposal is
   * about: read here, never answered.
   */
  payment_orders?: unknown
  agreement_kind?: unknown
}

interface ProposalPreview {
  payment_orders?: unknown
  agreement_kind?: unknown
  agreement?: { kind?: unknown } | null
}

/**
 * Is this what an employee is paid, all of it: a payroll proposal, a request
 * to sign a payment to an employee, or one about an employment agreement? One
 * that does not say whose payment or which kind of agreement it is about,
 * because it was staged before it did, may be.
 */
function isAboutPay(row: StoredProposal): boolean {
  const type = row.operation_type ?? ''
  if (isPayrollProposal(type)) return true
  const preview = row.preview_data as ProposalPreview | null | undefined
  if (type === SIGNATURE_REQUEST) {
    const payments = preview?.payment_orders ?? row.payment_orders
    return !Array.isArray(payments) || paysEmployee(payments)
  }
  // The agreement as it was proposed, and as an approval left it.
  const result = row.result_data as { kind?: unknown } | null | undefined
  const kinds = [row.agreement_kind, preview?.agreement_kind, preview?.agreement?.kind, result?.kind].filter(Boolean)
  // A fact about an agreement says so: most are about the company.
  if (type === 'arkiv_propose_fact') return kinds.includes(EMPLOYMENT)
  return AGREEMENT_PROPOSALS.has(type) && (kinds.length === 0 || kinds.includes(EMPLOYMENT))
}

/** May a caller with these scopes read what this proposal holds, and why it was refused? */
export function readsProposal(keyScopes: KeyScopes, row: StoredProposal): boolean {
  return readsPayroll(keyScopes) || !isAboutPay(row)
}

/** Does this proposal approve a payment to an employee? One read with neither its preview nor its payments may. */
function approvesEmployeePayment(row: StoredProposal): boolean {
  if (!PAYMENT_APPROVALS.has(row.operation_type ?? '')) return false
  const payments = row.preview_data === undefined ? row.payment_orders : row.preview_data
  return payments === undefined || paysEmployee(payments)
}

/** Does this proposal say what somebody is paid, or who is, so that a part of it is read with payroll:read? */
export function namesPay(row: StoredProposal): boolean {
  return isAboutPay(row) || approvesEmployeePayment(row)
}

/**
 * May a caller with these scopes be handed a link whose page shows the whole
 * proposal to whoever opens it (./bankid-link)?
 */
export function mayHoldItsLink(keyScopes: KeyScopes, row: StoredProposal): boolean {
  return readsPayroll(keyScopes) || !namesPay(row)
}

/** A row as it is answered: without what was selected only to be read here. */
type ReadProposal<Row> = Omit<Row, 'title_i18n' | 'payment_orders' | 'agreement_kind'>

/** An approval of a payment to an employee, for a caller who may not read whom. */
function withoutEmployees(keyScopes: KeyScopes, proposal: StoredProposal, titleMessage: unknown): Record<string, unknown> {
  const told = Object.entries(proposal).map(([column, value]): [string, unknown] => {
    if (column === 'title' && proposal.operation_type === 'approve_payment_orders_new_payee') return [column, fixedWords(proposal, value, titleMessage)]
    // Written by whoever staged, approved or refused it: it can name who is paid, and what.
    if (column === 'agent_reason' || column === 'rejection_reason') return [column, null]
    const cut = payeesAsReadBy(keyScopes, value)
    return [column, column === 'preview_data' && (cut as { approval_note?: unknown } | null)?.approval_note ? { ...(cut as object), approval_note: null } : cut]
  })
  return Object.fromEntries(told)
}

/** A part of an answer about a proposal, as its staging or a refused approval gives it, with who is paid in it as the caller may read it. */
export function proposalPartAsReadBy<Part>(keyScopes: KeyScopes, operationType: string | null | undefined, part: Part): Part {
  return NAMES_PAYEES.has(operationType ?? '') ? payeesAsReadBy(keyScopes, part) : part
}

/**
 * The row as the caller may read it, with the columns it came with. What a
 * key may not read is null, apart from the title (its fixed words) and the
 * preview and result (one line that says which scope they take). A column
 * nobody has listed as told to every reader is null too.
 */
export function proposalAsReadBy<Row extends StoredProposal>(keyScopes: KeyScopes, row: Row): ReadProposal<Row> {
  const { title_i18n: titleMessage, payment_orders: _payments, agreement_kind: _kind, ...proposal } = row
  if (readsPayroll(keyScopes) || !namesPay(row)) {
    if (!('preview_data' in proposal)) return proposal
    return { ...proposal, preview_data: previewAsReadBy(keyScopes, row.operation_type, proposal.preview_data) }
  }
  if (!isAboutPay(row)) return withoutEmployees(keyScopes, proposal, titleMessage) as ReadProposal<Row>
  const told = Object.entries(proposal).map(([column, value]): [string, unknown] => {
    if (TOLD_TO_EVERY_READER.has(column)) return [column, value]
    if (column === 'title') return [column, fixedWords(row, value, titleMessage)]
    return [column, value && (column === 'preview_data' || column === 'result_data') ? WITHHELD : null]
  })
  return Object.fromEntries(told) as ReadProposal<Row>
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
 * The answer of an approval of this proposal as the caller may read it: of
 * one about pay, a key without payroll:read is told where it landed, and that
 * there is more to read. Why it was refused is told by its code, in the
 * registry's words.
 */
export function approvalAsReadBy(keyScopes: KeyScopes, proposal: StoredProposal, answer: Record<string, unknown>): Record<string, unknown> {
  if (readsProposal(keyScopes, { ...proposal, result_data: answer.data })) return proposalPartAsReadBy(keyScopes, proposal.operation_type, answer)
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
  const reads = receipt.proposed_by ? readsProposal(keyScopes, receipt.proposed_by) : readsPayroll(keyScopes)
  return reads ? receipt : { ...receipt, agent_reason: null }
}
