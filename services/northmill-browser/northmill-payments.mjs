import { createHash } from 'node:crypto'
import { mkdir, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Refusal } from './policy.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CREATE = 'B2b_businessAccount_createUpdateTransaction'
const SIGN = 'bankAccounts_transferBatches_sign'
const LOOKUP = 'bankAccounts_validateNumber'
const STATUS = 'bankAccounts_transferBatches_signStatus'
// Published in Northmill's web app index-CE_8DGZ1.js, inspected 2026-12-09.
export const PAYMENT_QUERIES = Object.freeze({
  [CREATE]: `mutation B2b_businessAccount_createUpdateTransaction($accountId: String!, $isSaveRecipient: Boolean!, $isEditTransaction: Boolean!, $request: PostTransactionPrivateRequestDto!) {
    data: b2b_businessAccount_createUpdateTransaction(accountId: $accountId, isSaveRecipient: $isSaveRecipient, isEditTransaction: $isEditTransaction, request: $request) { transactionRequestId amount }
  }`,
  [SIGN]: `mutation bankAccounts_transferBatches_sign($accountId: String!, $batchId: String!, $request: SignTransferBatchRequest!) {
    data: bankAccounts_transferBatches_sign(accountId: $accountId, batchId: $batchId, request: $request) { autoStartToken retrieveToken transferBatchId }
  }`,
  [LOOKUP]: `mutation bankAccounts_validateNumber($accountNumber: String!, $accountNumberType: String!, $ocrNumber: String) {
    data: bankAccounts_validateNumber(accountNumber: $accountNumber, accountNumberType: $accountNumberType, ocrNumber: $ocrNumber) {
      accountNumber bank clearingNumber isOcrValid isOcrValidationRequired isValid supportedTransferMethods validatedNumber ocrNumber name
    }
  }`,
  [STATUS]: `query bankAccounts_transferBatches_signStatus($batchId: String!, $request: GetTransferBatchesSignStatusRequest!) {
    data: bankAccounts_transferBatches_signStatus(batchId: $batchId, request: $request) { signatureStatus transferBatchStatus statusMessage hintCode qrCode }
  }`,
})
// These literal documents contain no string literals. GraphQL commas, like whitespace, are optional.
const queryKey = query => typeof query === 'string' ? query.replace(/\b__typename\b/g, '').replace(/[\s,]+/g, '') : null

export function matchesPaymentDocument(operation, query) {
  return Object.hasOwn(PAYMENT_QUERIES, operation) && queryKey(query) === queryKey(PAYMENT_QUERIES[operation])
}

/** Apollo's native link appends ?opname=<operationName> to every request. */
export function northmillGraphqlUrl(raw, operationName) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && url.hostname === 'bff-api.web.prod.northmill.tech' &&
      !url.username && !url.password && !url.port && url.pathname === '/graphql' && !url.hash &&
      [...url.searchParams.keys()].every(key => key === 'opname') && url.searchParams.getAll('opname').length <= 1 &&
      (!url.searchParams.has('opname') || url.searchParams.get('opname') === operationName)
  } catch { return false }
}
const fail = code => { throw new Refusal(code, 409) }
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',')
const validMapping = value => exactKeys(value, ['cashAccountId', 'ledgerAccount']) &&
  typeof value.cashAccountId === 'string' && UUID.test(value.cashAccountId) &&
  typeof value.ledgerAccount === 'string' && /^19\d{2}$/.test(value.ledgerAccount)
const differentMappings = (a, b) => validMapping(a) && validMapping(b) && a.cashAccountId.toLowerCase() !== b.cashAccountId.toLowerCase() && a.ledgerAccount !== b.ledgerAccount

function checkedPayee(input, debtorMapping) {
  if (!input || typeof input !== 'object') fail('INVALID_PAYMENT_INTENT')
  if (['bankgiro', 'plusgiro'].includes(input.type)) {
    if (!exactKeys(input, ['type', 'number']) || typeof input.number !== 'string' || !/^\d{2,10}$/.test(input.number)) fail('INVALID_PAYMENT_INTENT')
    return Object.freeze({ type: input.type, number: input.number })
  }
  if (!validMapping(debtorMapping) || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 140) fail('INVALID_PAYMENT_INTENT')
  if (input.type === 'internal_account') {
    if (!exactKeys(input, ['type', 'accountId', 'name', 'mapping']) || typeof input.accountId !== 'string' ||
        !/^[a-zA-Z0-9-]{1,100}$/.test(input.accountId) || !differentMappings(debtorMapping, input.mapping)) fail('TRANSFER_MAPPING_REQUIRED')
    return Object.freeze({ type: input.type, accountId: input.accountId, name: input.name,
      mapping: Object.freeze({ cashAccountId: input.mapping.cashAccountId, ledgerAccount: input.mapping.ledgerAccount }) })
  }
  if (input.type === 'bank_account') {
    if (!exactKeys(input, ['type', 'clearing', 'account', 'name', ...(input.mapping ? ['mapping'] : [])]) ||
        typeof input.clearing !== 'string' || !/^(?:\d{4}|8\d{4})$/.test(input.clearing) ||
        typeof input.account !== 'string' || !/^\d{1,17}$/.test(input.account) ||
        (input.mapping && !differentMappings(debtorMapping, input.mapping))) fail('INVALID_PAYMENT_INTENT')
    return Object.freeze({ type: input.type, clearing: input.clearing, account: input.account, name: input.name,
      ...(input.mapping ? { mapping: Object.freeze({ cashAccountId: input.mapping.cashAccountId, ledgerAccount: input.mapping.ledgerAccount }) } : {}) })
  }
  fail('INVALID_PAYMENT_INTENT')
}

/** An immutable instruction from Accounted's approved order, never from a browser form. */
export function paymentIntent(input) {
  if (!exactKeys(input, ['companyId', 'orderId', 'organizationNumber', 'accountId', 'amountOre', 'executionDate', 'payee', 'reference',
    ...(input?.debtorMapping ? ['debtorMapping'] : []), ...(input?.note !== undefined ? ['note'] : []), ...(input?.attempt !== undefined ? ['attempt'] : [])])) fail('INVALID_PAYMENT_INTENT')
  const payee = checkedPayee(input.payee, input.debtorMapping)
  const transfer = ['bank_account', 'internal_account'].includes(payee.type)
  if (!UUID.test(input.companyId) || !UUID.test(input.orderId) || !/^\d{10}$/.test(input.organizationNumber) ||
      typeof input.accountId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(input.accountId) ||
      (input.attempt !== undefined && (!Number.isSafeInteger(input.attempt) || input.attempt < 2 || input.attempt > 100)) ||
      !Number.isSafeInteger(input.amountOre) || input.amountOre <= 0 || input.amountOre > 999_999_999_999 ||
      typeof input.executionDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.executionDate) ||
      !Number.isFinite(Date.parse(input.executionDate)) || new Date(input.executionDate).toISOString().slice(0, 10) !== input.executionDate ||
      (input.debtorMapping && !validMapping(input.debtorMapping)) ||
      // Northmill's own form takes no other characters in the payer's own note.
      (input.note !== undefined && (typeof input.note !== 'string' || !/^[a-zA-Z0-9 åäöÅÄÖ]{1,120}$/.test(input.note) || input.note !== input.note.trim())) ||
      (payee.type === 'internal_account' && payee.accountId === input.accountId) ||
      !exactKeys(input.reference, ['type', 'value']) || !['ocr', 'message'].includes(input.reference.type) ||
      (transfer && input.reference.type !== 'message') ||
      typeof input.reference.value !== 'string' || !input.reference.value.trim() || input.reference.value.length > (transfer ? 120 : 25) ||
      /[\r\n\x00-\x1f]/.test(input.reference.value) ||
      (input.reference.type === 'ocr' && !/^\d{2,25}$/.test(input.reference.value))) fail('INVALID_PAYMENT_INTENT')
  // Explicit order makes the approval independent of JSON property insertion order.
  return Object.freeze({ companyId: input.companyId.toLowerCase(), orderId: input.orderId.toLowerCase(),
    organizationNumber: input.organizationNumber, accountId: input.accountId, amountOre: input.amountOre,
    executionDate: input.executionDate, payee, ...(input.attempt ? { attempt: input.attempt } : {}), ...(input.note ? { note: input.note } : {}),
    reference: Object.freeze({ type: input.reference.type, value: input.reference.value }),
    ...(input.debtorMapping ? { debtorMapping: Object.freeze({ cashAccountId: input.debtorMapping.cashAccountId, ledgerAccount: input.debtorMapping.ledgerAccount }) } : {}) })
}

export function paymentDigest(intent) {
  return createHash('sha256').update(JSON.stringify(paymentIntent(intent))).digest('hex')
}

/** Existing first-attempt paths stay compatible with the original private journal. */
export function paymentStorageStem(intent) {
  const value = paymentIntent(intent)
  return `${value.orderId}${value.attempt ? `.${value.attempt}` : ''}`
}

/**
 * One durable claim per order and operation. A crash or unanswered bank call keeps the claim:
 * reopening the browser cannot silently submit again. Nothing here stores a login or BankID token.
 * The directory must be private, persistent and on a filesystem supporting exclusive create/fsync.
 */
export class PaymentClaims {
  constructor(directory) { this.directory = directory }
  async claim(intent, operation) {
    if (!['create', 'sign', 'cancel'].includes(operation)) fail('INVALID_PAYMENT_OPERATION')
    const checked = paymentIntent(intent)
    const directory = join(this.directory, checked.companyId)
    if (operation === 'create' && checked.attempt) {
      const previous = { ...checked }; delete previous.attempt
      if (checked.attempt > 2) previous.attempt = checked.attempt - 1
      let proof
      try { proof = JSON.parse(await readFile(join(directory, `${paymentStorageStem(previous)}.state.json`), 'utf8')) } catch { fail('PAYMENT_CANCELLATION_PROOF_REQUIRED') }
      if (proof.state !== 'cancelled' || proof.intent?.orderId !== checked.orderId || proof.intent?.companyId !== checked.companyId ||
          (proof.intent?.attempt ?? 1) !== checked.attempt - 1) fail('PAYMENT_CANCELLATION_PROOF_REQUIRED')
    }
    // The operator creates the persistent root first. Do not silently fall back to temp storage.
    try { await mkdir(directory, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    const path = join(directory, `${paymentStorageStem(checked)}.${operation}.json`)
    let file
    try { file = await open(path, 'wx', 0o600) }
    catch (error) { if (error.code === 'EEXIST') fail('PAYMENT_ALREADY_ATTEMPTED'); throw error }
    try {
      await file.writeFile(JSON.stringify({ digest: paymentDigest(checked), operation, startedAt: new Date().toISOString() }))
      await file.sync()
    } finally { await file.close() }
    // Persist the directory entry too before letting a request reach the bank.
    const parent = await open(directory, 'r')
    try { await parent.sync() } finally { await parent.close() }
    const root = await open(this.directory, 'r')
    try { await root.sync() } finally { await root.close() }
  }
  async attempted(intent, operation) {
    const checked = paymentIntent(intent)
    if (!['create', 'sign', 'cancel'].includes(operation)) fail('INVALID_PAYMENT_OPERATION')
    try { await readFile(join(this.directory, checked.companyId, `${paymentStorageStem(checked)}.${operation}.json`)); return true }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
  }
}

/** Validate the native portal's outgoing create, including fields that could alter its meaning. */
export function matchesCreate(intent, variables) {
  if (!exactKeys(variables, ['accountId', 'isSaveRecipient', 'isEditTransaction', 'request'])) return false
  const request = variables.request
  if (variables.accountId !== intent.accountId || variables.isSaveRecipient !== false || variables.isEditTransaction !== false ||
      !exactKeys(request, ['amount', 'valueDate', 'message', 'referenceNumber', 'note', 'transferMethod', 'transferType', 'recipientDetails', 'transactionRequestId'])) return false
  const recipient = request.recipientDetails
  if (!(request.amount === intent.amountOre / 100 && request.valueDate === intent.executionDate && request.note === (intent.note ?? '') &&
      request.transferType === 'BankTransfer' && UUID.test(request.transactionRequestId) &&
      exactKeys(recipient, ['id', 'accountNumber', 'name', 'accountNumberType', 'type', 'identity', 'accountId']) &&
      recipient.id === null && recipient.type === null && recipient.identity === null &&
      typeof recipient.name === 'string' && recipient.name.trim().length > 0)) return false
  if (intent.payee.type === 'internal_account') {
    return request.transferMethod === 'Internal' && request.message === intent.reference.value && request.referenceNumber === null &&
      recipient.accountId === intent.payee.accountId && recipient.accountNumber === null && recipient.accountNumberType === null && recipient.name === intent.payee.name
  }
  if (intent.payee.type === 'bank_account') {
    return request.transferMethod === 'SwedishBankAccount' && request.message === intent.reference.value && request.referenceNumber === null &&
      recipient.accountId === null && recipient.accountNumber === `${intent.payee.clearing}-${intent.payee.account}` &&
      recipient.accountNumberType === 'SwedishAccountNumber' && recipient.name === intent.payee.name
  }
  return request.message === null && request.referenceNumber === intent.reference.value && recipient.accountId === null &&
    request.transferMethod === (intent.payee.type === 'bankgiro' ? 'BankGiro' : 'PlusGiro') && recipient.accountNumber === intent.payee.number &&
    recipient.accountNumberType === (intent.payee.type === 'bankgiro' ? 'BankGiroNumber' : 'PlusGiroNumber')
}

/**
 * The bank's batch status is a signature-processing result, not proof of a debit.
 * Even Completed + Processed must wait for the bank transaction before bookkeeping settlement.
 */
export function signingState(data) {
  if (!data || !['InProgress', 'Completed', 'Failed'].includes(data.signatureStatus) ||
      !['Pending', 'Processing', 'Processed', 'PartiallyProcessed', 'Failed'].includes(data.transferBatchStatus)) return 'unknown'
  if (data.signatureStatus === 'Failed') return 'signature_failed'
  if (data.signatureStatus === 'InProgress') return 'awaiting_signature'
  if (['Pending', 'Processing'].includes(data.transferBatchStatus)) return 'processing'
  if (data.transferBatchStatus === 'Processed') return 'accepted'
  // A partial/failed processing result may still have effects at the bank. Never retry automatically.
  return 'needs_review'
}

/**
 * An additional gate on the native portal's GraphQL transport. The existing statement adapter
 * remains read-only. The private payment connector supplies the approved instruction.
 * An authenticated Accounted caller must supply its server-approved intent and a verified bank
 * company/account binding; the browser can never choose those values.
 */
export class NorthmillPaymentGate {
  constructor(intent, claims, binding) {
    this.intent = paymentIntent(intent)
    if (!binding || binding.organizationNumber !== this.intent.organizationNumber || binding.accountId !== this.intent.accountId) fail('PAYMENT_ACCOUNT_MISMATCH')
    if (!claims || typeof claims.claim !== 'function') fail('PAYMENT_CLAIMS_REQUIRED')
    this.claims = claims
    this.approved = false
    this.createStarted = false
    this.signStarted = false
    this.transactionId = null
    this.batchId = null
    this.retrieveToken = null
    this.state = 'prepared'
  }
  approve(digest) {
    if (digest !== paymentDigest(this.intent) || this.createStarted) fail('PAYMENT_APPROVAL_MISMATCH')
    this.approved = true
  }
  async authorize(operationName, variables) {
    if (operationName === LOOKUP) return
    if (operationName === STATUS) {
      if (!this.batchId || !this.retrieveToken || !exactKeys(variables, ['batchId', 'request']) ||
          variables.batchId !== this.batchId || !exactKeys(variables.request, ['retrieveToken']) ||
          variables.request.retrieveToken !== this.retrieveToken) fail('PAYMENT_STATUS_MISMATCH')
      return
    }
    if (!this.approved) fail('PAYMENT_APPROVAL_REQUIRED')
    if (operationName === CREATE) {
      if (this.createStarted || !matchesCreate(this.intent, variables)) fail('PAYMENT_CREATE_REFUSED')
      // Set synchronously before awaiting disk: concurrent requests cannot pass together.
      this.createStarted = true
      this.state = 'create_unknown'
      await this.claims.claim(this.intent, 'create')
      this.transactionId = variables.request.transactionRequestId
      return
    }
    if (operationName === SIGN) {
      return authorizeSigning([this], variables)
    }
    fail('PAYMENT_OPERATION_REFUSED')
  }
  observe(operationName, answer) {
    const data = answer?.data?.data
    if (answer?.errors?.length || !data) return // Unclear outcome stays held, never retried.
    if (operationName === CREATE && this.state === 'create_unknown' &&
        data.transactionRequestId === this.transactionId && data.amount === this.intent.amountOre / 100) this.state = 'draft_created'
    if (operationName === SIGN && this.state === 'sign_unknown' && data.transferBatchId === this.batchId &&
        typeof data.retrieveToken === 'string' && data.retrieveToken.length > 0) {
      this.retrieveToken = data.retrieveToken // Ephemeral; never written to the claim log.
      this.state = 'awaiting_signature'
    }
    if (operationName === STATUS && this.retrieveToken && this.state !== 'signature_failed') {
      const next = signingState(data)
      if (next === 'signature_failed' || !['accepted', 'needs_review'].includes(this.state)) this.state = next
    }
  }
}

/** One BankID over exactly these approved drafts of one company and account: their ids in order and their whole sum. */
export async function authorizeSigning(gates, variables) {
  const request = variables?.request, [first] = gates, ids = gates.map(gate => gate.transactionId)
  if (!first || gates.some(gate => !gate.approved || gate.state !== 'draft_created' || gate.signStarted || !gate.transactionId ||
        gate.intent.companyId !== first.intent.companyId || gate.intent.accountId !== first.intent.accountId) || new Set(ids).size !== ids.length ||
      !exactKeys(variables, ['accountId', 'batchId', 'request']) || variables.accountId !== first.intent.accountId || !UUID.test(variables.batchId) ||
      !exactKeys(request, ['AuthenticationType', 'TotalAmount', 'TransferIds', 'UseFakeBankId']) ||
      ![1, 2].includes(request.AuthenticationType) || request.UseFakeBankId !== null ||
      request.TotalAmount !== gates.reduce((sum, gate) => sum + gate.intent.amountOre, 0) / 100 || !Array.isArray(request.TransferIds) ||
      request.TransferIds.length !== ids.length || ids.some((id, i) => request.TransferIds[i] !== id)) fail('PAYMENT_SIGN_REFUSED')
  // Set synchronously before awaiting disk: concurrent requests cannot pass together.
  for (const gate of gates) { gate.signStarted = true; gate.state = 'sign_unknown' }
  for (const gate of gates) await gate.claims.claim(gate.intent, 'sign')
  for (const gate of gates) gate.batchId = variables.batchId
}

/**
 * Install on a dedicated, already authenticated payment browser before opening its payment view.
 * Unknown queries, extra operations, batches and persisted-query extensions are refused.
 * Additional READ queries must be literal documents verified from the bank's published app.
 * Fetch never retries or follows redirects; an unreadable answer keeps the durable attempt held.
 */
export async function installPaymentGate(page, gate, readQueries = []) {
  if (readQueries.some(query => typeof query !== 'string' || !/^\s*query\b/.test(query) || /\bmutation\b/.test(query))) fail('INVALID_READ_QUERY')
  const reads = new Set(readQueries.map(queryKey))
  const handler = async route => {
    const request = route.request()
    if (request.method() === 'OPTIONS') return route.continue()
    let response
    try {
      const body = request.postDataJSON()
      if (!exactKeys(body, ['operationName', 'query', 'variables'])) fail('PAYMENT_DOCUMENT_REFUSED')
      if (!northmillGraphqlUrl(request.url(), body.operationName) || request.method() !== 'POST') fail('PAYMENT_TRANSPORT_REFUSED')
      const key = queryKey(body.query)
      const expected = Object.hasOwn(PAYMENT_QUERIES, body.operationName) ? PAYMENT_QUERIES[body.operationName] : null
      if (expected) {
        if (!matchesPaymentDocument(body.operationName, body.query)) fail('PAYMENT_DOCUMENT_REFUSED')
        await gate.authorize(body.operationName, body.variables)
      } else if (!reads.has(key)) fail('PAYMENT_DOCUMENT_REFUSED')
      response = await route.fetch({ maxRetries: 0, maxRedirects: 0, timeout: 20_000 })
      if (expected && response.status() === 200) gate.observe(body.operationName, await response.json())
      await route.fulfill({ response })
    } catch (error) {
      // Neither exception messages nor bank bodies are logged or returned.
      await route.fulfill({ status: error instanceof Refusal ? error.status : 502, contentType: 'application/json',
        body: JSON.stringify({ errors: [{ message: error instanceof Refusal ? error.code : 'PAYMENT_OUTCOME_UNKNOWN' }] }) })
    } finally { await response?.dispose() }
  }
  await page.route('**/graphql*', handler)
  gate.attachedPage = page
  return async () => { gate.attachedPage = null; await page.unroute('**/graphql*', handler) }
}
