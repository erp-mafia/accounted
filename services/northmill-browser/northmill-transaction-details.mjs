// What a Northmill bank row is, beyond the statement's CSV line: its own transaction id and type
// (from the account's transaction list), where an executed payment went (the payment list's
// Completed requests carry the recipient), and the bank's own receipt PDF for one transaction.
// Reads only. Every document is a literal from Northmill's published index-CE_8DGZ1.js, read
// 2026-12-14 and verified against a live login 2026-12-15.
import { PAYMENT_LIST, PAYMENT_LIST_READ } from './northmill-native-documents.mjs'

export const TRANSACTION_LIST = 'b2b_shared_accountTransactions'
export const TRANSACTION_PDF = 'bankAccounts_private_accountsTransactionDetailsPdf'
export const TRANSACTION_DETAIL = 'b2b_shared_transactionDetailsModalContent'
export const TRANSACTION_READS = Object.freeze({
  [TRANSACTION_LIST]: 'query b2b_shared_accountTransactions(\n    $accountId: String!\n    $pageNumber: Int!\n    $dateFrom: String!\n    $dateTo: String!\n    $productType: String!\n  ) {\n    screen: b2b_shared_accountTransactions(\n      accountId: $accountId\n      pageNumber: $pageNumber\n      dateFrom: $dateFrom\n      dateTo: $dateTo\n      productType: $productType\n    ) {\n      items\n      metadata\n      actions\n    }\n  }',
  [TRANSACTION_DETAIL]: 'query b2b_shared_transactionDetailsModalContent($accountId: String!, $transactionId: String!, $productType: String!) {\n    screen: b2b_shared_transactionDetailsModalContent(\n      accountId: $accountId\n      transactionId: $transactionId\n      productType: $productType\n    ) {\n      content\n      metadata\n    }\n  }',
  [TRANSACTION_PDF]: 'query bankAccounts_private_accountsTransactionDetailsPdf($accountId: String!, $transactionId: String!) {\n    data: bankAccounts_private_accountsTransactionDetailsPdf(accountId: $accountId, transactionId: $transactionId) {\n      statementPdf\n    }\n  }',
})

/** The list's productType: the portal's own for a business account and for a Sparkonto. */
const PRODUCT_TYPE = Object.freeze({ business: 'transactional', savings: 'savings' })
const MAX_LIST_PAGES = 8
const MAX_PAYMENT_PAGES = 4
/** A transaction receipt is one page, about 67 KB; anything near this is not one. */
export const MAX_RECEIPT_BYTES = 2 * 1024 * 1024
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MONTHS = { jan: 1, feb: 2, mar: 3, mars: 3, apr: 4, maj: 5, jun: 6, juni: 6, jul: 7, juli: 7, aug: 8, sep: 9, sept: 9, okt: 10, nov: 11, dec: 12 }
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const text = (value, max = 200) => typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : null

/** "11 dec. 2026" (the list's date line) as 2026-12-11; null for anything else. */
export function swedishDate(value) {
  const match = /^(\d{1,2})\s+([a-zåäö]+)\.?\s+(\d{4})$/i.exec(String(value ?? '').trim())
  const month = match ? MONTHS[match[2].toLowerCase()] : null
  if (!month) return null
  const day = Number(match[1])
  if (day < 1 || day > 31) return null
  return `${match[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** The rows of one list answer: id, type, the text the statement shows, date and signed amount. */
export function listedTransactions(answer) {
  const screen = answer?.data?.screen
  let items = screen?.items
  if (typeof items === 'string') { try { items = JSON.parse(items) } catch { return null } }
  if (!Array.isArray(items)) return null
  const rows = []
  for (const item of items) {
    const props = item?.props, params = props?.onPress?.params
    const date = swedishDate(props?.leading?.description)
    if (!params || !UUID.test(params.transactionId ?? '') || !Number.isFinite(params.amount) || !date) continue
    rows.push({ transactionId: params.transactionId, type: text(params.transactionType, 60), title: text(props.leading?.title), date, amount: params.amount })
  }
  let metadata = screen?.metadata
  if (typeof metadata === 'string') { try { metadata = JSON.parse(metadata) } catch { metadata = null } }
  return { rows, more: metadata?.hasMoreItems === true }
}

/** The account's transactions between two dates, page by page (the list counts pages from 1). */
export async function readTransactions(execute, accountId, { from, to, savings = false }) {
  const rows = []
  for (let pageNumber = 1; pageNumber <= MAX_LIST_PAGES; pageNumber++) {
    const answer = await execute(TRANSACTION_LIST, TRANSACTION_READS[TRANSACTION_LIST], { accountId, pageNumber, dateFrom: from, dateTo: to, productType: savings ? PRODUCT_TYPE.savings : PRODUCT_TYPE.business })
    const page = answer?.errors?.length ? null : listedTransactions(answer)
    if (!page) return pageNumber === 1 ? null : rows
    rows.push(...page.rows)
    if (!page.more || page.rows.length === 0) break
  }
  return rows
}

/** Facts one detail view lists at most: the portal shows four or five. */
export const MAX_FACTS = 12

/**
 * The label and text of each line in the portal's detail view of one transaction
 * ("Bankgironummer" 5050-1055, "Transaktionsdatum", ...), in order; null when the answer is
 * not one. Only those lines: the view's other parts are layout.
 */
export function detailFacts(answer) {
  let content = answer?.data?.screen?.content
  if (typeof content === 'string') { try { content = JSON.parse(content) } catch { return null } }
  if (!content || typeof content !== 'object') return null
  const facts = []
  const walk = (node, depth) => {
    if (depth > 12 || facts.length >= MAX_FACTS || !node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) walk(child, depth + 1); return }
    if (node.type === 'ListDetailsSummaryItem') {
      const label = text(node.props?.label, 60), value = text(node.props?.text, 120)
      if (label && value) facts.push({ label, text: value })
      return
    }
    for (const child of Object.values(node)) walk(child, depth + 1)
  }
  walk(content, 0)
  return facts
}

/** One transaction's detail view as facts; null when it cannot be read. */
export async function readFacts(execute, accountId, transactionId, { savings = false } = {}) {
  const answer = await execute(TRANSACTION_DETAIL, TRANSACTION_READS[TRANSACTION_DETAIL], { accountId, transactionId, productType: savings ? PRODUCT_TYPE.savings : PRODUCT_TYPE.business })
  return answer?.errors?.length ? null : detailFacts(answer)
}

/** The executed payments of one answer, with where each went. */
export function completedPayments(answer) {
  const requests = answer?.data?.data?.transactionRequests
  if (!Array.isArray(requests)) return null
  const rows = []
  for (const row of requests) {
    const amount = row?.amount?.amount, date = row?.executionDate?.slice?.(0, 10)
    if (!Number.isFinite(amount) || !ISO_DATE.test(date ?? '')) continue
    const recipient = row.recipientDetails ?? {}
    rows.push({
      executionDate: date, amount, message: text(row.message), transferMethod: text(row.transferMethod, 40),
      recipientName: text(recipient.name), recipientAccount: text(recipient.accountNumber, 40), recipientAccountType: text(recipient.accountNumberType, 40),
    })
  }
  return { rows, more: answer.data.data.hasNextPage === true }
}

/** Executed payments from one account, newest pages first, on or after `from`. */
export async function readCompleted(execute, accountId, { from }) {
  const rows = []
  for (let pageNumber = 1; pageNumber <= MAX_PAYMENT_PAGES; pageNumber++) {
    const answer = await execute(PAYMENT_LIST, PAYMENT_LIST_READ, { accountId, pageNumber, status: 'Completed' })
    const page = answer?.errors?.length ? null : completedPayments(answer)
    if (!page) break
    rows.push(...page.rows.filter(row => row.executionDate >= from))
    if (!page.more) break
  }
  return rows
}

/** The bank's receipt for one transaction, as PDF bytes; null when the answer is not one. */
export async function readReceipt(execute, accountId, transactionId) {
  const answer = await execute(TRANSACTION_PDF, TRANSACTION_READS[TRANSACTION_PDF], { accountId, transactionId })
  const body = answer?.data?.data?.statementPdf
  if (answer?.errors?.length || typeof body !== 'string' || body.length > MAX_RECEIPT_BYTES * 1.4) return null
  const bytes = Buffer.from(body.replace(/^data:[^,]*,/, ''), 'base64')
  return bytes.length > 0 && bytes.length <= MAX_RECEIPT_BYTES && bytes.subarray(0, 5).toString() === '%PDF-' ? bytes : null
}
