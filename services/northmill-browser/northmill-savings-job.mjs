import { randomUUID } from 'node:crypto'
import { Refusal } from './policy.mjs'
import { paymentIntent, paymentDigest } from './northmill-payments.mjs'
import { SAVINGS_WITHDRAW_READ, SAVINGS_WITHDRAW_CREATE } from './northmill-native-documents.mjs'
const READ = 'B2b_savingsFeature_withdrawScreenData', CREATE = 'BankAccounts_private_postTransaction'
// The bank's own withdrawal form takes no longer message.
const MESSAGE_MAX = 12
const refuse = code => { throw new Refusal(code, 409) }
export const savingsToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(new Date())
const digits = value => typeof value === 'string' && /^[\d\s-]+$/.test(value) ? value.replace(/[\s-]/g, '') : null

/** The savings product only pays the bank's already registered withdrawal account. */
export function savingsWithdrawalBinding(rawIntent, destination, data) {
  const intent = paymentIntent(rawIntent), p = intent.payee
  const target = p.type === 'internal_account' ? destination && !destination.savings && destination.clearing ?
    { clearing: destination.clearing, account: destination.number, mapping: p.mapping } : null : p.type === 'bank_account' && p.mapping ? p : null
  if (!target || !target.mapping) refuse('SAVINGS_OWN_ACCOUNT_REQUIRED')
  const account = data?.withdrawalAccount
  if (!account?.bankName || typeof account.bankName !== 'string' || account.bankName.length > 140 ||
      !digits(account.number) || digits(account.number) !== `${target.clearing}${target.account}`) refuse('SAVINGS_WITHDRAWAL_ACCOUNT_MISMATCH')
  if (!Array.isArray(data.transferMethods) || !data.transferMethods.includes('SwedishBankAccount') ||
      data.balance?.available?.currencyCode !== 'SEK' || !Number.isFinite(data.balance.available.amount)) refuse('SAVINGS_WITHDRAWAL_UNSUPPORTED')
  return { intent: paymentIntent({ ...intent, payee: { type: 'bank_account', clearing: target.clearing, account: target.account,
    mapping: target.mapping, name: account.bankName } }), account: { number: account.number, bankName: account.bankName } }
}

/** Savings authorization happens in the bank login; the submit button sends a withdrawal once. */
export class NativeSavingsJob {
  constructor(intent, account, claims, journal, execute) {
    this.intent = paymentIntent(intent)
    if (this.intent.payee.type !== 'bank_account' || !this.intent.payee.mapping ||
        digits(account?.number) !== `${this.intent.payee.clearing}${this.intent.payee.account}` || account.bankName !== this.intent.payee.name) refuse('SAVINGS_WITHDRAWAL_ACCOUNT_MISMATCH')
    this.account = account; this.claims = claims; this.journal = journal; this.execute = execute
    this.gate = { state: 'prepared', transactionId: null, batchId: null, product: 'savings_withdrawal', bankReceipt: null }
    this.createStarted = false; this.signStarted = false
  }
  public() {
    return { orderId: this.intent.orderId, digest: paymentDigest(this.intent), accountId: this.intent.accountId,
      transactionId: this.gate.transactionId, state: this.gate.state, payeeName: this.intent.payee.name,
      flow: 'savings_withdrawal', challenge: null }
  }
  async restore() {
    const saved = await this.journal.read(this.intent)
    if (!saved) return
    if (saved.product !== 'savings_withdrawal' || paymentDigest(saved.intent) !== paymentDigest(this.intent)) refuse('PAYMENT_APPROVAL_MISMATCH')
    if (saved.state === 'accepted' && !saved.bankReceipt) refuse('PAYMENT_STATUS_UNKNOWN')
    Object.assign(this.gate, { transactionId: saved.transactionId, state: saved.state, bankReceipt: saved.bankReceipt ?? null })
    this.createStarted = Boolean(saved.transactionId)
    this.signStarted = await this.claims.attempted(this.intent, 'sign')
  }
  async create(digest) {
    if (digest !== paymentDigest(this.intent)) refuse('PAYMENT_APPROVAL_MISMATCH')
    if (this.createStarted) refuse('PAYMENT_ALREADY_ATTEMPTED')
    if (this.intent.reference.value.length > MESSAGE_MAX) refuse('SAVINGS_MESSAGE_TOO_LONG')
    await this.claims.claim(this.intent, 'create')
    this.createStarted = true
    this.gate.transactionId = randomUUID(); this.gate.state = 'draft_created'
    await this.journal.write(this.intent, this.gate)
    return this.public()
  }
  async sign(method) {
    if (!['qr', 'same_device'].includes(method) || !this.createStarted || this.signStarted || this.gate.state !== 'draft_created') refuse('PAYMENT_SIGN_REFUSED')
    const answer = await this.execute(READ, SAVINGS_WITHDRAW_READ, { accountId: this.intent.accountId })
    if (answer?.errors?.length) refuse('PAYMENT_STATUS_UNKNOWN')
    const verified = savingsWithdrawalBinding(this.intent, null, answer?.data?.data)
    if (verified.account.number !== this.account.number || verified.account.bankName !== this.account.bankName) refuse('SAVINGS_WITHDRAWAL_ACCOUNT_MISMATCH')
    if (answer.data.data.balance.available.amount < this.intent.amountOre / 100) refuse('SAVINGS_INSUFFICIENT_BALANCE')
    await this.claims.claim(this.intent, 'sign')
    this.signStarted = true; this.gate.state = 'sign_unknown'
    await this.journal.write(this.intent, this.gate)
    const result = await this.execute(CREATE, SAVINGS_WITHDRAW_CREATE, { accountId: this.intent.accountId, request: {
      transactionRequestId: this.gate.transactionId, amount: this.intent.amountOre / 100, message: this.intent.reference.value, note: this.intent.note ?? '',
      transferMethod: 'SwedishBankAccount', transferType: 'Withdrawal',
      // The bank withdraws at once: the day is the one it is submitted, not the one it was prepared.
      valueDate: savingsToday(),
      recipientDetails: { name: this.account.bankName, id: null, accountNumber: this.account.number, accountNumberType: 'SwedishAccountNumber', type: 'PrivatePerson', identity: null },
    } })
    const receipt = result?.data?.bankAccounts_private_postTransaction
    const reference = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200
    if (result?.errors?.length || receipt?.transactionRequestId !== this.gate.transactionId || ![receipt.referenceId, receipt.paymentId].some(reference)) refuse('PAYMENT_OUTCOME_UNKNOWN')
    this.gate.bankReceipt = { referenceId: reference(receipt.referenceId) ? receipt.referenceId : null, paymentId: reference(receipt.paymentId) ? receipt.paymentId : null }
    this.gate.state = 'accepted'
    await this.journal.write(this.intent, this.gate)
    return this.public()
  }
  readState() { return Promise.resolve(this.public()) }
  poll() { return this.readState() }
  async cancel() {
    // There is no public cancellation protocol for a submitted savings withdrawal.
    if (this.signStarted || this.gate.state === 'accepted') return this.public()
    if (this.gate.state !== 'cancelled') {
      await this.claims.claim(this.intent, 'cancel')
      this.gate.state = 'cancelled'
      await this.journal.write(this.intent, this.gate)
    }
    return this.public()
  }
}
