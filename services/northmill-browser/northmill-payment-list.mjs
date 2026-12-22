import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Refusal } from './policy.mjs'
import { PAYMENT_LIST, PAYMENT_LIST_READ, NATIVE_PAYMENT_READS, NATIVE_CANCEL } from './northmill-native-documents.mjs'
import { nativeExecutionDay } from './northmill-payment-job.mjs'
import { PaymentJournal } from './northmill-payment-journal.mjs'

const DELETE = 'b2b_businessAccount_deleteTransactionRequests'
const DETAILS = 'B2b_businessAccount_paymentAndTransferScreenData'
/** The tabs of the bank's own payment list: unsigned, upcoming and refused. */
const LISTED = ['Pending', 'Scheduled', 'Failed']
// States in which the bank held the payment. A create or sign whose answer was lost is left to a person.
const HELD = ['draft_created', 'awaiting_signature', 'processing', 'accepted', 'signature_failed', 'needs_review']
const MAX_PAGES = 20
const ID = /^[a-zA-Z0-9-]{1,100}$/
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const refuse = code => { throw new Refusal(code, 409) }
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',')
const text = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null

const validCancel = (cancel, accounts) => exactKeys(cancel, ['transactionId', 'cashAccountId', 'amountOre', 'executionDate']) && ID.test(cancel.transactionId) &&
  accounts.some(row => row.cashAccountId === cancel.cashAccountId) && Number.isSafeInteger(cancel.amountOre) && cancel.amountOre > 0 && /^\d{4}-\d{2}-\d{2}$/.test(cancel.executionDate)

/**
 * What a sync may ask for: one company's own accounts, the payments imported earlier that should
 * still be there, and at most one payment made at the bank that a person asked to have cancelled.
 */
export function paymentSyncOptions(input) {
  if (!exactKeys(input, ['companyId', 'organizationNumber', 'accounts', 'known', ...(input && 'cancel' in input ? ['cancel'] : []), ...(input && 'statements' in input ? ['statements'] : [])]) || !UUID.test(input.companyId) || !/^\d{10}$/.test(input.organizationNumber) ||
      !Array.isArray(input.accounts) || input.accounts.length < 1 || input.accounts.length > 5 || !Array.isArray(input.known) || input.known.length > 25 ||
      input.accounts.some(row => !exactKeys(row, ['cashAccountId', 'number', 'clearing']) || !UUID.test(row.cashAccountId) || !/^\d{4,25}$/.test(row.number) ||
        row.clearing !== null && !/^\d{4,5}$/.test(row.clearing)) ||
      input.known.some(row => !exactKeys(row, ['transactionId', 'cashAccountId', 'executionDate']) || !ID.test(row.transactionId) || !UUID.test(row.cashAccountId) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(row.executionDate)) || 'cancel' in input && !validCancel(input.cancel, input.accounts) ||
      'statements' in input && !validStatements(input.statements)) refuse('INVALID_PAYMENT_SYNC')
  return input
}

/** The accounts whose statements are read in the same login; a savings account by its OCR. */
function validStatements(rows) {
  return Array.isArray(rows) && rows.length >= 1 && rows.length <= 6 && new Set(rows.map(row => row?.cashAccountId)).size === rows.length &&
    rows.every(row => exactKeys(row, ['cashAccountId', 'number', 'savings']) && UUID.test(row.cashAccountId) && typeof row.number === 'string' && /^\d{4,25}$/.test(row.number) && typeof row.savings === 'boolean')
}

/** Every request in the bank's list. A page that cannot be read fails the whole read: a partial list proves nothing gone. */
async function listed(execute, accountId) {
  const rows = new Map()
  for (const status of LISTED) {
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) refuse('PAYMENT_LIST_TOO_LONG')
      const answer = await execute(PAYMENT_LIST, PAYMENT_LIST_READ, { accountId, pageNumber: page, status })
      const data = answer?.data?.data
      if (answer?.errors?.length || !Array.isArray(data?.transactionRequests) || typeof data.hasNextPage !== 'boolean' ||
          data.transactionRequests.some(row => !ID.test(row?.transactionRequestId ?? ''))) refuse('PAYMENT_LIST_UNREADABLE')
      for (const row of data.transactionRequests) rows.set(row.transactionRequestId, { ...row, status: row.status || status })
      if (!data.hasNextPage) break
    }
  }
  return rows
}

/** This company's own sent payments, the latest attempt of each order. */
async function journaled(root, companyId) {
  const directory = join(root, companyId)
  const names = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  const latest = new Map(), orders = new Map()
  for (const name of names.filter(value => value.endsWith('.state.json'))) {
    const entry = JSON.parse(await readFile(join(directory, name), 'utf8'))
    if (!entry.transactionId || entry.product === 'savings_withdrawal' || entry.intent?.companyId !== companyId) continue
    orders.set(entry.transactionId, entry.intent.orderId)
    const other = latest.get(entry.intent.orderId)
    if (!other || (entry.intent.attempt ?? 1) > (other.intent.attempt ?? 1)) latest.set(entry.intent.orderId, entry)
  }
  return { orders, entries: [...latest.values()] }
}

/** The status the bank gives for one request, or null when it shows none. */
async function detail(execute, accountId, transactionId) {
  const answer = await execute(DETAILS, NATIVE_PAYMENT_READS[DETAILS], { accountId, defaultAccountId: accountId, transferRequestId: transactionId })
  if (answer?.errors?.length) return null
  const rows = answer?.data?.data?.editTransactionsData
  const match = (Array.isArray(rows) ? rows : rows ? [rows] : []).find(row => row.transactionRequestId === transactionId)
  return text(match?.status)
}

const day = now => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(now)

/**
 * The payments the bank holds, and what became of the ones it should hold but does not list.
 * `accounts` are the bank's own ids, already verified. A payment is cancelled when the bank says
 * so, or when it is neither listed nor found although its day has not come: it cannot have been
 * paid. One whose day has come may have been paid, so it is only reported as missing.
 */
export async function readPaymentList(execute, { companyId, accounts, known }, root, now = new Date()) {
  const today = day(now), requests = [], checked = [], seen = new Set()
  const { orders, entries } = await journaled(root, companyId)
  for (const { cashAccountId, accountId } of accounts) {
    for (const [transactionId, row] of await listed(execute, accountId)) {
      if (seen.has(transactionId)) continue
      seen.add(transactionId)
      const to = row.recipientDetails ?? {}
      requests.push({ transactionId, cashAccountId, orderId: orders.get(transactionId) ?? null, status: row.status,
        amount: Number(row.amount?.amount), currency: text(row.amount?.currencyCode), executionDate: nativeExecutionDay(row.executionDate),
        message: text(row.message), reference: text(row.referenceNumber) ?? text(row.ocrNumber), method: text(row.transferMethod),
        recipient: { name: text(to.name), number: text(to.accountNumber), numberType: text(to.accountNumberType) } })
    }
  }
  const outcome = async (accountId, transactionId, executionDate) => {
    const status = await detail(execute, accountId, transactionId)
    if (status === 'Canceled' || status === null && executionDate > today) return 'cancelled'
    return status === 'Completed' ? 'completed' : 'missing'
  }
  const journal = new PaymentJournal(root)
  for (const entry of entries) {
    const { intent, transactionId } = entry
    if (seen.has(transactionId)) continue
    if (entry.state === 'cancelled') { checked.push({ transactionId, orderId: intent.orderId, outcome: 'cancelled' }); continue }
    if (!HELD.includes(entry.state) || !accounts.some(row => row.accountId === intent.accountId)) continue
    // Long past its day: settled by the bank statement, no reason to keep asking.
    if (intent.executionDate < day(new Date(now.getTime() - 14 * 86_400_000))) continue
    const result = await outcome(intent.accountId, transactionId, intent.executionDate)
    // The proof a later attempt of the same order needs.
    if (result === 'cancelled') await journal.write(intent, { ...entry, state: 'cancelled' })
    checked.push({ transactionId, orderId: intent.orderId, outcome: result })
  }
  for (const row of known) {
    const account = accounts.find(item => item.cashAccountId === row.cashAccountId)
    if (!account || seen.has(row.transactionId)) continue
    checked.push({ transactionId: row.transactionId, orderId: null, outcome: await outcome(account.accountId, row.transactionId, row.executionDate) })
  }
  return { requests, checked }
}

/**
 * Delete one payment made at the bank, and answer the list as it is afterwards. The list just read must
 * hold it with the amount and day the person saw, and a payment sent from here has its own cancel.
 * Asking again is safe: a payment already gone is not deleted twice.
 */
export async function cancelListedPayment(execute, cancel, accounts, list) {
  const { transactionId } = cancel
  if (list.checked.some(row => row.transactionId === transactionId && row.outcome === 'cancelled')) return list
  const row = list.requests.find(item => item.transactionId === transactionId && item.cashAccountId === cancel.cashAccountId)
  const account = accounts.find(item => item.cashAccountId === cancel.cashAccountId)
  if (!row || !account || row.orderId || !['Pending', 'Scheduled'].includes(row.status)) refuse('PAYMENT_CANCEL_NOT_AVAILABLE')
  if (Math.round(row.amount * 100) !== cancel.amountOre || row.executionDate !== cancel.executionDate) refuse('PAYMENT_CHANGED_AT_BANK')
  // A lost, absent, false or partial answer is never a confirmation.
  const answer = await execute(DELETE, NATIVE_CANCEL, { accountId: account.accountId, transactionRequestIds: [transactionId] }).catch(() => null)
  if (answer?.errors?.length || answer?.data?.[DELETE] !== true) refuse('PAYMENT_CANCEL_NOT_CONFIRMED')
  return { requests: list.requests.filter(item => item.transactionId !== transactionId),
    checked: [...list.checked.filter(item => item.transactionId !== transactionId), { transactionId, orderId: null, outcome: 'cancelled' }] }
}
