import { randomUUID } from 'node:crypto'
import { Refusal } from './policy.mjs'
import { authorizeSigning, NorthmillPaymentGate, PAYMENT_QUERIES, matchesCreate, paymentDigest, paymentIntent } from './northmill-payments.mjs'
import { NATIVE_PAYMENT_READS, NATIVE_CANCEL } from './northmill-native-documents.mjs'
const CREATE = 'B2b_businessAccount_createUpdateTransaction', SIGN = 'bankAccounts_transferBatches_sign'
const STATUS = 'bankAccounts_transferBatches_signStatus', DETAILS = 'B2b_businessAccount_paymentAndTransferScreenData'
const refuse = code => { throw new Refusal(code, 409) }

export function nativeCreateVariables(intent, transactionId) {
  const p = intent.payee, internal = p.type === 'internal_account', account = p.type === 'bank_account'
  return { accountId: intent.accountId, isSaveRecipient: false, isEditTransaction: false, request: {
    amount: intent.amountOre / 100, valueDate: intent.executionDate, note: intent.note ?? '', transferType: 'BankTransfer', transactionRequestId: transactionId,
    transferMethod: internal ? 'Internal' : account ? 'SwedishBankAccount' : p.type === 'bankgiro' ? 'BankGiro' : 'PlusGiro',
    message: internal || account ? intent.reference.value : null, referenceNumber: internal || account ? null : intent.reference.value,
    recipientDetails: { id: null, name: p.name || 'Recipient', type: null, identity: null,
      accountId: internal ? p.accountId : null, accountNumber: internal ? null : account ? `${p.clearing}-${p.account}` : p.number,
      accountNumberType: internal ? null : account ? 'SwedishAccountNumber' : p.type === 'bankgiro' ? 'BankGiroNumber' : 'PlusGiroNumber' },
  } }
}

/** Native dates with an offset are instants; compare their Swedish banking day. */
export function nativeExecutionDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value)) return null
  const day = value.slice(0, 10), calendar = new Date(`${day}T00:00:00Z`)
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== day) return null
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return day
  const instant = new Date(value)
  return Number.isFinite(instant.getTime()) ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(instant) : null
}
const bankDigits = value => typeof value === 'string' && /^[\d\s-]+$/.test(value) ? value.replace(/[\s-]/g, '') : null
const blankToNull = value => value == null || typeof value === 'string' && !value.trim() ? null : value

/** Normalize representation only. The existing exact instruction guard remains authoritative. */
export function nativeReadVariables(intent, row) {
  const variables = nativeCreateVariables(intent, row.transactionRequestId), expected = variables.request
  const recipient = { ...row.recipientDetails, id: null, type: null, identity: null }
  if (expected.recipientDetails.accountNumber && bankDigits(recipient.accountNumber) === bankDigits(expected.recipientDetails.accountNumber)) recipient.accountNumber = expected.recipientDetails.accountNumber
  recipient.accountId = blankToNull(recipient.accountId)
  recipient.accountNumber = blankToNull(recipient.accountNumber)
  recipient.accountNumberType = blankToNull(recipient.accountNumberType)
  const amount = row.amount?.amount
  // The bank may repeat the approved giro reference as the message. Any other text is a real difference.
  const echoed = row.message === intent.reference.value ? null : blankToNull(row.message)
  const reference = blankToNull(row.referenceNumber), ocr = blankToNull(row.ocrNumber)
  Object.assign(expected, {
    amount: typeof amount === 'string' && /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(amount) ? Number(amount) : amount,
    valueDate: nativeExecutionDay(row.executionDate), message: expected.message === null ? echoed : row.message,
    referenceNumber: intent.reference.type === 'ocr' ? reference ?? ocr : reference,
    // The note is the payer's own and moves no money: one the bank leaves out is no difference.
    note: blankToNull(row.note) ?? expected.note, transferMethod: row.transferMethod, recipientDetails: recipient,
  })
  // Conflicting bank reference fields are not a formatting difference.
  if (intent.reference.type === 'ocr' && reference && ocr && reference !== ocr) expected.referenceNumber = null
  return variables
}

/** A single approved order. The injected transport has no retry and uses one authenticated browser. */
export class NativePaymentJob {
  constructor(intent, claims, journal, execute, recipientName = null, defaultAccountId = intent.accountId) {
    this.gate = new NorthmillPaymentGate(intent, claims, { organizationNumber: intent.organizationNumber, accountId: intent.accountId })
    this.journal = journal; this.execute = execute; this.challenge = null; this.cancelled = false; this.cancelStarted = false; this.recipientName = recipientName; this.defaultAccountId = defaultAccountId
    // Every payment the same BankID signs: one answer moves them all.
    this.signedWith = [this]
  }
  get intent() { return this.gate.intent }
  async restore() {
    const saved = await this.journal.read(this.intent)
    if (!saved) return
    if (saved.product === 'savings_withdrawal') refuse('PAYMENT_PRODUCT_MISMATCH')
    if (paymentDigest(saved.intent) !== paymentDigest(this.intent)) {
      const comparable = value => value.payee.type === 'internal_account' ? { ...value, payee: { ...value.payee, name: 'Own account' } } : value
      if (paymentDigest(comparable(saved.intent)) !== paymentDigest(comparable(this.intent))) refuse('PAYMENT_APPROVAL_MISMATCH')
      this.gate.intent = paymentIntent(saved.intent)
    }
    Object.assign(this.gate, { transactionId: saved.transactionId, batchId: saved.batchId,
      approved: true, createStarted: true, signStarted: Boolean(saved.batchId), state: saved.state })
    this.cancelled = saved.state === 'cancelled'
  }
  public() {
    return { orderId: this.intent.orderId, digest: paymentDigest(this.intent), accountId: this.intent.accountId,
      transactionId: this.gate.transactionId, state: this.cancelled ? 'cancelled' : this.gate.state,
      payeeName: this.intent.payee.name ?? this.recipientName, challenge: this.challenge }
  }
  async call(operation, variables) {
    await this.gate.authorize(operation, variables)
    // Persist chosen request IDs before the write, including a request whose answer is lost.
    if (operation === CREATE) await this.journal.write(this.intent, this.gate)
    const answer = await this.execute(operation, PAYMENT_QUERIES[operation], variables)
    for (const job of operation === STATUS ? this.signedWith.filter(job => !job.cancelled) : [this]) {
      job.gate.observe(operation, answer)
      if (operation !== STATUS || !['awaiting_signature', 'processing'].includes(job.gate.state)) await job.journal.write(job.intent, job.gate)
    }
    return answer
  }
  async create(digest) {
    if (this.gate.createStarted) refuse('PAYMENT_ALREADY_ATTEMPTED')
    this.gate.approve(digest)
    const variables = nativeCreateVariables(this.intent, randomUUID())
    if (['bankgiro', 'plusgiro'].includes(this.intent.payee.type)) {
      if (!this.recipientName) refuse('PAYMENT_RECIPIENT_UNVERIFIED')
      variables.request.recipientDetails.name = this.recipientName
    }
    await this.call(CREATE, variables)
    if (this.gate.state !== 'draft_created') refuse('PAYMENT_OUTCOME_UNKNOWN')
    return this.public()
  }
  /** One BankID for this payment and any others from the same account. */
  async sign(method, others = []) {
    const jobs = [this, ...others]
    if (!['qr', 'same_device'].includes(method) || jobs.some(job => job.cancelled || job.gate.signStarted || !job.gate.createStarted)) refuse('PAYMENT_SIGN_REFUSED')
    for (const job of jobs) await job.readState()
    if (jobs.every(job => job.gate.state === 'accepted')) return this.public()
    if (jobs.some(job => job.gate.state !== 'draft_created')) refuse('PAYMENT_SIGN_REFUSED')
    const variables = { accountId: this.intent.accountId, batchId: randomUUID(), request: {
      AuthenticationType: method === 'qr' ? 1 : 2, TotalAmount: jobs.reduce((sum, job) => sum + job.intent.amountOre, 0) / 100,
      TransferIds: jobs.map(job => job.gate.transactionId), UseFakeBankId: null,
    } }
    await authorizeSigning(jobs.map(job => job.gate), variables)
    for (const job of jobs) job.signedWith = jobs
    // Persist the batch before the write, including a request whose answer is lost.
    for (const job of jobs) await job.journal.write(job.intent, job.gate)
    const answer = await this.execute(SIGN, PAYMENT_QUERIES[SIGN], variables)
    for (const job of jobs) { job.gate.observe(SIGN, answer); await job.journal.write(job.intent, job.gate) }
    if (this.gate.state !== 'awaiting_signature') refuse('PAYMENT_OUTCOME_UNKNOWN')
    const token = answer?.data?.data?.autoStartToken
    this.challenge = { autostartToken: typeof token === 'string' && /^[0-9a-f-]{36}$/i.test(token) ? token : null, qrData: null }
    return this.poll()
  }
  async poll() {
    if (!this.gate.batchId || !this.gate.retrieveToken) return this.readState()
    const answer = await this.call(STATUS, { batchId: this.gate.batchId, request: { retrieveToken: this.gate.retrieveToken } })
    const qr = answer?.data?.data?.qrCode
    let qrImage = null
    if (typeof qr === 'string' && qr.length < 200000 && /^[A-Za-z0-9+/]+={0,2}$/.test(qr)) {
      const png = Buffer.from(qr, 'base64')
      if (png.length >= 24 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
          png.readUInt32BE(16) > 0 && png.readUInt32BE(16) <= 2048 && png.readUInt32BE(20) > 0 && png.readUInt32BE(20) <= 2048) qrImage = `data:image/png;base64,${qr}`
    }
    this.challenge = this.gate.state === 'awaiting_signature' ? { ...this.challenge, qrImage,
      qrData: typeof qr === 'string' && /^bankid\.[A-Za-z0-9.\-_]+$/.test(qr) ? qr : null } : null
    for (const job of this.signedWith) if (!job.cancelled) job.challenge = this.challenge
    return this.public()
  }
  async readState() {
    if (!this.gate.transactionId || this.cancelled) return this.public()
    const answer = await this.execute(DETAILS, NATIVE_PAYMENT_READS[DETAILS], {
      accountId: this.intent.accountId, defaultAccountId: this.defaultAccountId, transferRequestId: this.gate.transactionId,
    })
    const rows = answer?.data?.data?.editTransactionsData
    const matches = (Array.isArray(rows) ? rows : rows ? [rows] : []).filter(row => row.transactionRequestId === this.gate.transactionId)
    if (answer?.errors?.length || matches.length !== 1) refuse('PAYMENT_STATUS_UNKNOWN')
    const row = matches[0]
    this.nativeTransactionStatus = row.status
    const variables = nativeReadVariables(this.intent, row)
    if (!matchesCreate(this.intent, variables) || row.amount?.currencyCode !== 'SEK') {
      const expected = nativeCreateVariables(this.intent, row.transactionRequestId).request
      if (['bankgiro', 'plusgiro'].includes(this.intent.payee.type)) expected.recipientDetails.name = variables.request.recipientDetails.name
      const fields = ['amount', 'valueDate', 'message', 'referenceNumber', 'note', 'transferMethod', 'recipientDetails']
        .filter(key => key === 'recipientDetails'
          ? Object.keys(expected[key]).some(k => variables.request[key][k] !== expected[key][k])
          : variables.request[key] !== expected[key])
      if (row.amount?.currencyCode !== 'SEK') fields.push('currency')
      console.warn('Northmill payment read differs from review', { fields, executionDate: row.executionDate,
        amountType: typeof row.amount?.amount, recipientNumberType: row.recipientDetails?.accountNumberType,
        messageIsReference: row.message === this.intent.reference.value,
        messageIsBlank: blankToNull(row.message) === null, messageLength: row.message?.length ?? 0,
        recipientFields: ['accountId', 'accountNumber', 'accountNumberType', 'name']
          .filter(key => variables.request.recipientDetails[key] !== expected.recipientDetails[key]),
        recipientHasAccountId: Boolean(row.recipientDetails?.accountId),
        recipientHasName: typeof row.recipientDetails?.name === 'string' && Boolean(row.recipientDetails.name.trim()),
        recipientKeys: Object.keys(row.recipientDetails ?? {}) })
      refuse('PAYMENT_STATUS_MISMATCH')
    }
    // Completed here is still not statement evidence. Settlement follows the bank debit.
    const state = { Pending: 'draft_created', Scheduled: 'accepted', Completed: 'accepted', Failed: 'needs_review' }[row.status]
    if (!state) refuse('PAYMENT_STATUS_UNKNOWN')
    // A failed signature never becomes accepted through an optimistic payment read.
    if (this.gate.state !== 'signature_failed') {
      const pendingAfterSign = state === 'draft_created' && this.gate.signStarted
      const knownSignature = ['accepted', 'processing'].includes(this.gate.state)
      this.gate.state = pendingAfterSign ? knownSignature ? this.gate.state : this.gate.retrieveToken ? 'awaiting_signature' : 'needs_review' : state
    }
    await this.journal.write(this.intent, this.gate)
    return this.public()
  }
  async cancel() {
    if (!this.gate.transactionId || this.cancelled) return this.public()
    if (this.cancelStarted) refuse('PAYMENT_CANCEL_OUTCOME_UNKNOWN')
    await this.readState()
    if (!['Pending', 'Scheduled'].includes(this.nativeTransactionStatus)) refuse('PAYMENT_CANCEL_NOT_AVAILABLE')
    this.cancelStarted = true
    await this.gate.claims.claim(this.intent, 'cancel')
    const answer = await this.execute('b2b_businessAccount_deleteTransactionRequests', NATIVE_CANCEL,
      { accountId: this.intent.accountId, transactionRequestIds: [this.gate.transactionId] })
    // An absent, false or partial response is never a cancellation confirmation.
    if (answer?.errors?.length || answer?.data?.b2b_businessAccount_deleteTransactionRequests !== true) refuse('PAYMENT_CANCEL_NOT_CONFIRMED')
    this.cancelled = true; this.challenge = null; this.gate.state = 'cancelled'
    await this.journal.write(this.intent, this.gate)
    return this.public()
  }
}
