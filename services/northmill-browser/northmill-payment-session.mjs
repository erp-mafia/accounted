import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { NorthmillAdapter, connector as statements } from './northmill.mjs'
import { Refusal, allowedBankUrl } from './policy.mjs'
import { paymentIntent, PaymentClaims, northmillGraphqlUrl, PAYMENT_QUERIES } from './northmill-payments.mjs'
import { NativeSavingsJob, savingsWithdrawalBinding } from './northmill-savings-job.mjs'
import { NATIVE_PAYMENT_READS } from './northmill-native-documents.mjs'
import { PaymentJournal } from './northmill-payment-journal.mjs'
import { NativePaymentJob } from './northmill-payment-job.mjs'
import { cancelListedPayment, paymentSyncOptions, readPaymentList } from './northmill-payment-list.mjs'
import { readCompleted, readFacts, readReceipt, readTransactions } from './northmill-transaction-details.mjs'
const BANK_API = 'https://bff-api.web.prod.northmill.tech/**'
// Nobody is signing: the login can serve another payment. A signed payment the bank still processes stands on its own.
const SETTLED = ['prepared', 'draft_created', 'processing', 'accepted', 'cancelled', 'signature_failed', 'needs_review']
const SIGNED = ['processing', 'accepted', 'needs_review', 'cancelled']
// How long a finished login stays after the signing, for the app to read the outcome.
const SIGNED_GRACE_MS = 20_000, PROCESSING_GRACE_MS = 60_000
/** The most payments one BankID signs, as northmill/provider.ts says. */
const MAX_PAYMENTS = 20
/** How far back a sync reads what each row is and where it went. */
const DETAIL_DAYS = 60
/** Outgoing rows per account whose detail view (the payee's giro) is read, the newest first. */
const MAX_DETAIL_VIEWS = 30
/** Receipts one sync may ask for: the rows still without underlag, newest first. */
export const MAX_RECEIPTS = 25
const isoDay = ms => new Date(ms).toISOString().slice(0, 10)
const ACCOUNTS = 'B2b_businessAccount_getMyAccountsForInternalTransfer'
/** The company a session acts for: one payment's, or the payment list's. */
export const sessionParty = options => options.intent ?? options.sync
const statementFailure = error => error instanceof Refusal ? error.code : 'BANK_LAYOUT_CHANGED'
const refuse = code => { throw new Refusal(code, 409) }
const number = value => String(value ?? '').replace(/[\s-]/g, '')
/** An IBAN as the app stores one (no spaces, upper case); null for anything that is not one. */
const ibanText = value => { const text = String(value ?? '').replace(/\s+/g, '').toUpperCase(); return /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(text) ? text : null }
const nativeIdentity = (row, expected, savings, clearing = null) => savings ? number(row.ocrNumber) === expected :
  number(row.accountNumber) === expected || Boolean(clearing && number(row.accountNumber) === `${clearing}${expected}`)

export class NorthmillPaymentAdapter {
  constructor(chromium) { this.bank = new NorthmillAdapter(chromium) }
  async open(org, options) {
    if (org !== sessionParty(options).organizationNumber) refuse('COMPANY_MISMATCH')
    const root = process.env.NORTHMILL_PAYMENT_CLAIMS_DIR
    const info = root ? await stat(root).catch(() => null) : null
    if (!info?.isDirectory() || (info.mode & 0o077) !== 0) refuse('PAYMENT_STORAGE_REQUIRED')
    const bank = await this.bank.open(org, { accountNumber: options.accountNumber, accountType: options.accountType })
    return new NativePaymentPage(bank, options, root)
  }
}

/** Authentication stays within this browser; the app receives only bank IDs and BankID challenges. */
export class NativePaymentPage {
  constructor(bank, options, root) {
    this.bank = bank; this.page = bank.page; this.options = options; this.root = root; this.headers = null; this.job = null; this.others = []; this.signedAt = null; this.payments = null; this.statements = null; this.details = null; this.bound = null; this.handedOver = false; this.verified = false
    // Capture only the bank's own authenticated read headers in memory. Never log or persist these.
    this.page.on('request', request => {
      let body
      try { body = request.postDataJSON() } catch { return }
      if (request.method() !== 'POST' || !northmillGraphqlUrl(request.url(), body?.operationName) ||
          typeof body?.query !== 'string' || !/^\s*query\b/.test(body.query)) return
      const headers = request.headers()
      if (/^Bearer [^\s]+$/.test(headers.authorization ?? '')) this.headers = {
        authorization: headers.authorization, region: 'SE', locale: headers.locale || 'sv-SE', 'Client-App': 'WebApp',
      }
    })
  }
  async execute(operationName, query, variables) {
    if (!this.headers) refuse('BANK_AUTHENTICATION_REQUIRED')
    const response = await this.page.context().request.post(`https://bff-api.web.prod.northmill.tech/graphql?opname=${operationName}`, {
      headers: { ...this.headers, 'content-type': 'application/json' }, data: { operationName, query, variables },
      maxRetries: 0, maxRedirects: 0, timeout: 20000,
    })
    try {
      if (!response.ok()) refuse('PAYMENT_BANK_RESPONSE_UNKNOWN')
      return await response.json()
    } finally { await response.dispose() }
  }
  /** Take another payment of the same company in this login. False while one is being sent or signed. */
  handOver(options) {
    const current = sessionParty(this.options), next = sessionParty(options)
    if (next?.companyId !== current.companyId || next.organizationNumber !== current.organizationNumber) return false
    if (this.jobs().some(job => !SETTLED.includes(job.public().state))) return false
    this.handedOver ||= Boolean(this.job || this.payments)
    this.options = options; this.job = null; this.others = []; this.signedAt = null; this.payments = null; this.statements = null; this.details = null; this.bound = null
    this.bank.retarget(options)
    return true
  }
  /** The session's payments, the one it was opened for first. */
  jobs() { return this.job ? [this.job, ...this.others] : [] }
  /** Outcomes of signed payments, for the app to read after this login has closed. */
  results() {
    return Object.fromEntries(this.jobs().filter(job => (job.gate?.signStarted || job.signStarted) && SIGNED.includes(job.public().state))
      .map(job => [job.public().orderId, { ...job.public(), challenge: null }]))
  }
  /** Follows a started BankID with nobody watching. True once it is signed and the login can be closed. */
  async followSigning(now) {
    const jobs = this.jobs(), withdrawal = jobs.length === 1 && jobs[0].public().flow === 'savings_withdrawal'
    const followed = jobs.find(job => job.gate?.retrieveToken && ['awaiting_signature', 'processing'].includes(job.public().state))
    if (followed) await followed.poll()
    const states = jobs.map(job => job.public().state)
    const signed = states.length > 0 && states.every(state => SIGNED.includes(state)) && states.some(state => state !== 'cancelled') &&
      (withdrawal ? jobs[0].signStarted && states[0] === 'accepted' : jobs.some(job => job.gate?.retrieveToken))
    if (!signed) { this.signedAt = null; return false }
    this.signedAt ??= now
    return now - this.signedAt >= (states.includes('processing') ? PROCESSING_GRACE_MS : SIGNED_GRACE_MS)
  }
  async status() {
    for (const job of this.jobs()) if (job.gate.transactionId && ['create_unknown', 'sign_unknown', 'needs_review'].includes(job.gate.state)) await job.readState()
    if (this.job) return { state: 'accounts', actions: [], canExport: false, paymentReady: true, payment: this.job.public(),
      ...(this.others.length ? { group: this.jobs().map(job => job.public()) } : {}) }
    if (this.payments) return { state: 'accounts', actions: [], canExport: false, payments: this.payments }
    return { ...await this.bank.status(), canExport: false }
  }
  screen() { return this.bank.screen() }
  sameDevice() { return this.bank.sameDevice() }
  close() { this.headers = null; return this.bank.close() }
  action(input) {
    if (this.job || this.payments || input?.type !== 'navigate') refuse('INVALID_ACTION')
    return this.bank.action(input)
  }
  /** Read the bank's payment list. Nothing is created or signed; the one payment a person asked to have cancelled is deleted. */
  async readPayments() {
    const { companyId, accounts, known, cancel } = this.options.sync
    const answer = await this.execute(ACCOUNTS, NATIVE_PAYMENT_READS[ACCOUNTS], {})
    if (answer?.errors?.length || !Array.isArray(answer?.data?.data)) refuse('BANK_LAYOUT_CHANGED')
    const bound = accounts.map(account => {
      const matches = answer.data.data.filter(row => nativeIdentity(row, account.number, false, account.clearing))
      if (matches.length !== 1 || !matches[0].accountId) refuse('ACCOUNT_MISMATCH')
      return { cashAccountId: account.cashAccountId, accountId: matches[0].accountId }
    })
    this.bound = bound
    const execute = this.execute.bind(this)
    const list = await readPaymentList(execute, { companyId, accounts: bound, known }, this.root)
    this.payments = cancel ? await cancelListedPayment(execute, cancel, bound, list) : list
  }
  /**
   * For each business account whose statement was read: its transactions with the bank's own ids
   * and types, and the executed payments with their recipients, from DETAIL_DAYS back.
   */
  async readDetails() {
    // Business accounts: the ones readPayments bound by number and clearing, not looked up again.
    // A Sparkonto: by its OCR in the bank's account list. It makes no payments of its own.
    // Each with its IBAN, so a move between two of them is seen as the company's own.
    const { statements } = this.options.sync
    const answer = await this.execute(ACCOUNTS, NATIVE_PAYMENT_READS[ACCOUNTS], {})
    const rows = !answer?.errors?.length && Array.isArray(answer?.data?.data) ? answer.data.data : []
    const ibanOf = accountId => ibanText(rows.find(row => row.accountId === accountId)?.iban)
    const business = new Set(statements.filter(row => !row.savings).map(row => row.cashAccountId))
    const targets = (this.bound ?? []).filter(row => business.has(row.cashAccountId)).map(row => ({ ...row, savings: false }))
    for (const { cashAccountId, number: ocr } of statements.filter(row => row.savings)) {
      const matches = rows.filter(row => nativeIdentity(row, ocr, true))
      if (matches.length === 1 && matches[0].accountId) targets.push({ cashAccountId, accountId: matches[0].accountId, savings: true })
      else console.warn('Northmill savings account not found for details')
    }
    const execute = this.execute.bind(this), to = isoDay(Date.now()), from = isoDay(Date.now() - DETAIL_DAYS * 86_400_000)
    const accounts = []
    for (const { cashAccountId, accountId, savings: isSavings } of targets) {
      const transactions = await readTransactions(execute, accountId, { from, to, savings: isSavings })
      if (!transactions) { console.warn('Northmill transaction list not read', { savings: isSavings }); continue }
      // Where the money went, as the portal's detail view shows it: the list's order is newest first.
      for (const row of transactions.filter(t => t.amount < 0).slice(0, MAX_DETAIL_VIEWS)) {
        const facts = await readFacts(execute, accountId, row.transactionId, { savings: isSavings }).catch(() => null)
        if (facts?.length) row.facts = facts
      }
      accounts.push({ cashAccountId, accountId, iban: ibanOf(accountId), transactions, completed: isSavings ? [] : await readCompleted(execute, accountId, { from }) })
    }
    this.details = { from, to, accounts }
    console.info('Northmill details read', { accounts: accounts.length, transactions: accounts.reduce((n, a) => n + a.transactions.length, 0), completed: accounts.reduce((n, a) => n + a.completed.length, 0) })
  }
  /** What the app may read of the details: no bank account ids. */
  detailsReport() {
    if (!this.details) return null
    return { from: this.details.from, to: this.details.to, accounts: this.details.accounts.map(({ cashAccountId, iban, transactions, completed }) => ({ cashAccountId, iban, transactions, completed })) }
  }
  /** The bank's receipt for each asked transaction this sync listed; one that cannot be read is left out. */
  async receipts(body) {
    const asked = body?.transactions
    if (!this.details || !Array.isArray(asked) || asked.length === 0 || asked.length > MAX_RECEIPTS || Object.keys(body).length !== 1) refuse('INVALID_RECEIPTS_REQUEST')
    const execute = this.execute.bind(this), receipts = []
    for (const row of asked) {
      const account = this.details.accounts.find(a => a.cashAccountId === row?.cashAccountId)
      if (!account || !account.transactions.some(t => t.transactionId === row.transactionId)) refuse('INVALID_RECEIPTS_REQUEST')
      const pdf = await readReceipt(execute, account.accountId, row.transactionId).catch(() => null)
      if (pdf) receipts.push({ cashAccountId: row.cashAccountId, transactionId: row.transactionId, pdf: pdf.toString('base64') })
    }
    return { receipts }
  }
  /** The statements a sync asks for: the first account's is read already, one that fails leaves the others. */
  async readStatements(lead) {
    const { accounts: [first], statements } = this.options.sync, read = []
    if (lead.file) lead = { ...lead, balance: this.bank.balance ?? null }
    for (const { cashAccountId, number: accountNumber, savings } of statements) {
      let result = lead
      if (cashAccountId !== first.cashAccountId) {
        try {
          this.bank.retarget({ accountNumber, accountType: savings ? 'savings' : null })
          await this.bank.toStart()
          const file = await this.bank.autoExport()
          if (!file) refuse('BANK_AUTHENTICATION_REQUIRED')
          result = { file, balance: this.bank.balance ?? null }
        } catch (error) { result = { error: statementFailure(error) } }
      }
      if (result.error) console.warn('Northmill statement not read', { code: result.error, savings })
      read.push({ cashAccountId, ...(result.file ? { file: result.file.toString('base64'), balance: result.balance } : { error: result.error }) })
    }
    this.statements = read
  }
  async autoInspect() {
    // The company was verified earlier in this login: load the start page for fresh read headers, then read.
    const { sync } = this.options, again = this.handedOver && this.verified
    if (sync && again && !sync.statements) {
      this.headers = null
      await this.bank.toStart()
      return this.readPayments()
    }
    if (this.handedOver) {
      // Let the export run as in a fresh login; the read-only rule is set again below.
      await this.page.unroute(BANK_API)
      if (sync) this.headers = null
      await this.bank.toStart()
    }
    let failure = null
    // The company was verified earlier in this login: a statement that cannot be read leaves the payment list readable.
    const file = await this.bank.autoExport().catch(error => { if (!sync || !again) throw error; failure = statementFailure(error); return null })
    if (!file && !failure) refuse(this.handedOver ? 'BANK_AUTHENTICATION_REQUIRED' : 'BANK_LAYOUT_CHANGED')
    const source = new URL(this.page.url()), accountId = source.searchParams.get('accountId')
    if (!failure && (!allowedBankUrl(source.href) || !accountId)) refuse('ACCOUNT_MISMATCH')
    if (sync?.statements) await this.readStatements({ file, error: failure })
    // Native page requests remain read-only. Only the job's fixed, validated transport can write.
    await this.page.route(BANK_API, async route => {
      const req = route.request(); let query = ''
      try { query = req.postDataJSON()?.query ?? '' } catch { /* Invalid requests stay refused. */ }
      if (req.method() === 'OPTIONS' || /^\s*query\b/.test(query) && !/\bmutation\b/.test(query)) return route.fallback()
      return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ errors: [{ message: 'PAYMENT_UI_READ_ONLY' }] }) })
    })
    this.verified = true
    if (this.options.sync) {
      await this.readPayments()
      // What each row is and where it went: never fails the sync, which has what it came for.
      if (this.options.sync.statements) await this.readDetails().catch(error => { console.warn('Northmill details not read', { code: error?.code || error?.name }); this.details = null })
      return
    }
    if (this.options.accountType === 'savings') {
      const operation = 'B2b_savingsFeature_withdrawScreenData'
      const observed = this.page.waitForResponse(response => {
        try {
          const body = response.request().postDataJSON()
          return northmillGraphqlUrl(response.url(), body?.operationName) && body.operationName === operation && body.variables?.accountId === accountId
        } catch { return false }
      }, { timeout: 25000 })
      const url = new URL('/se/foretag/app/portal/savings/withdraw', source.origin)
      url.searchParams.set('accountId', accountId)
      const [response] = await Promise.all([observed, this.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 25000 })])
      const answer = await response.json()
      if (answer?.errors?.length) refuse('SAVINGS_WITHDRAWAL_UNSUPPORTED')
      const verified = savingsWithdrawalBinding({ ...this.options.intent, accountId }, this.options.destination, answer?.data?.data)
      this.job = new NativeSavingsJob(verified.intent, verified.account, new PaymentClaims(this.root), new PaymentJournal(this.root), this.execute.bind(this))
      await this.job.restore()
      return
    }
    const answer = await this.execute(ACCOUNTS, NATIVE_PAYMENT_READS[ACCOUNTS], {})
    if (answer?.errors?.length || !Array.isArray(answer?.data?.data)) refuse('BANK_LAYOUT_CHANGED')
    const accounts = answer.data.data
    const sources = accounts.filter(row => row.accountId === accountId && nativeIdentity(row, this.options.accountNumber, this.options.accountType === 'savings', this.options.sourceClearing))
    if (sources.length !== 1 || sources[0].balance?.currencyCode !== 'SEK' || sources[0].accountStatus === 'Closed') refuse('ACCOUNT_MISMATCH')
    let defaultAccountId = null
    const observed = this.page.waitForResponse(response => {
      try {
        const body = response.request().postDataJSON()
        return northmillGraphqlUrl(response.url(), body?.operationName) && body.operationName === 'B2b_businessAccount_paymentAndTransferScreenData' && body.variables?.accountId === accountId
      } catch { return false }
    }, { timeout: 25000 })
    const destinationUrl = new URL('/se/foretag/app/portal/transactional/account/pay-and-transfer', source.origin)
    destinationUrl.searchParams.set('accountId', accountId)
    // Observe the native app's own company/default-account context instead of guessing it.
    const [screenResponse] = await Promise.all([observed, this.page.goto(destinationUrl.href, { waitUntil: 'domcontentloaded', timeout: 25000 })])
    const screenData = await screenResponse.json()
    const variables = screenResponse.request().postDataJSON().variables
    if (screenData?.errors?.length || screenData?.data?.data?.accountDetails?.accountId !== accountId ||
        !accounts.some(row => row.accountId === variables.defaultAccountId)) refuse('ACCOUNT_MISMATCH')
    defaultAccountId = variables.defaultAccountId
    const context = { accountId, accounts, defaultAccountId }
    const job = await this.jobFor(this.options, context), others = []
    for (const payment of this.options.more ?? []) others.push(await this.jobFor(payment, context))
    this.job = job; this.others = others
  }
  /** One payment of the verified account: its recipient checked at the bank, earlier progress restored. */
  async jobFor({ intent: approved, destination }, { accountId, accounts, defaultAccountId }) {
    const intent = { ...approved, accountId }
    let recipientName = null
    if (intent.payee.type === 'internal_account') {
      const matches = accounts.filter(row => row.accountId !== accountId && nativeIdentity(row, destination.number, destination.savings, destination.clearing))
      if (matches.length !== 1 || matches[0].balance?.currencyCode !== 'SEK' || !matches[0].accountName || matches[0].accountStatus === 'Closed') refuse('TRANSFER_BANK_ACCOUNT_NOT_FOUND')
      intent.payee = { ...intent.payee, accountId: matches[0].accountId, name: matches[0].accountName }
    } else if (['bankgiro', 'plusgiro'].includes(intent.payee.type)) {
      const operation = 'bankAccounts_validateNumber'
      const lookup = await this.execute(operation, PAYMENT_QUERIES[operation], {
        accountNumber: intent.payee.number, accountNumberType: intent.payee.type === 'bankgiro' ? 'BankGiroNumber' : 'PlusGiroNumber',
        ocrNumber: intent.reference.type === 'ocr' ? intent.reference.value : null,
      })
      const payee = lookup?.data?.data
      if (lookup?.errors?.length || payee?.isValid !== true || !payee.name ||
          number(payee.validatedNumber || payee.accountNumber) !== intent.payee.number ||
          payee.isOcrValidationRequired && (intent.reference.type !== 'ocr' || payee.isOcrValid !== true)) refuse('PAYMENT_RECIPIENT_UNVERIFIED')
      recipientName = payee.name
    }
    const job = new NativePaymentJob(paymentIntent(intent), new PaymentClaims(this.root), new PaymentJournal(this.root),
      this.execute.bind(this), recipientName, defaultAccountId)
    await job.restore()
    if (job.gate.transactionId) await job.readState()
    return job
  }
  async payment(body) {
    if (!this.job) refuse('PAYMENT_NOT_READY')
    const jobs = this.jobs(), job = jobs.find(row => row.intent.orderId === body?.orderId)
    if (!job) refuse('PAYMENT_APPROVAL_MISMATCH')
    if (body.operation === 'create' && Object.keys(body).sort().join(',') === 'digest,operation,orderId') return job.create(body.digest)
    if (body.operation === 'sign' && Object.keys(body).sort().join(',') === 'method,operation,orderId') return job.sign(body.method)
    if (body.operation === 'sign' && Object.keys(body).sort().join(',') === 'method,operation,orderId,orderIds') {
      const ids = Array.isArray(body.orderIds) ? body.orderIds : [], chosen = ids.map(id => jobs.find(row => row.intent.orderId === id))
      if (chosen.length < 2 || new Set(ids).size !== ids.length || chosen[0] !== job || chosen.some(row => !row)) refuse('PAYMENT_APPROVAL_MISMATCH')
      return job.sign(body.method, chosen.slice(1))
    }
    if (Object.keys(body).sort().join(',') !== 'operation,orderId') refuse('INVALID_PAYMENT_OPERATION')
    if (body.operation === 'poll') return job.poll()
    if (body.operation === 'state') return job.readState()
    if (body.operation === 'cancel') return job.cancel()
    refuse('INVALID_PAYMENT_OPERATION')
  }
}

export const connector = {
  id: 'northmill-payment', Adapter: NorthmillPaymentAdapter, fileType: 'csv',
  parseOptions(body) {
    if (body?.sync !== undefined) {
      if (Object.keys(body).join(',') !== 'sync') refuse('INVALID_PAYMENT_SYNC')
      const sync = paymentSyncOptions(body.sync), [first] = sync.accounts
      // Never the same task twice: a new sync reads the list again.
      return { ...statements.parseOptions({ accountNumber: first.number }), sourceClearing: first.clearing, sync, intent: null, destination: null, paymentOrderId: `sync:${randomUUID()}` }
    }
    if (!body || Object.keys(body).some(k => !['intent', 'accountNumber', 'accountType', 'destination', 'sourceClearing', 'more'].includes(k))) refuse('INVALID_PAYMENT_INTENT')
    const intent = paymentIntent(body.intent)
    const opts = statements.parseOptions({ accountNumber: body.accountNumber, ...(body.accountType ? { accountType: body.accountType } : {}) })
    if (intent.accountId !== 'unbound' || !opts.accountNumber) refuse('INVALID_PAYMENT_INTENT')
    if (body.sourceClearing != null && (typeof body.sourceClearing !== 'string' || !/^\d{4,5}$/.test(body.sourceClearing))) refuse('INVALID_PAYMENT_INTENT')
    const destination = checkedDestination(intent, body.destination)
    const result = { ...opts, sourceClearing: body.sourceClearing, intent, destination, paymentOrderId: intent.orderId }
    if (body.more === undefined) return result
    // Several payments for one BankID: the same company and account. A savings withdrawal is submitted without one.
    if (!Array.isArray(body.more) || body.more.length < 1 || body.more.length >= MAX_PAYMENTS || opts.accountType === 'savings') refuse('INVALID_PAYMENT_INTENT')
    const more = body.more.map(row => {
      if (!row || Object.keys(row).some(k => !['intent', 'destination'].includes(k))) refuse('INVALID_PAYMENT_INTENT')
      const next = paymentIntent(row.intent)
      if (next.accountId !== 'unbound' || next.companyId !== intent.companyId || next.organizationNumber !== intent.organizationNumber) refuse('INVALID_PAYMENT_INTENT')
      return { intent: next, destination: checkedDestination(next, row.destination) }
    })
    const intents = [intent, ...more.map(row => row.intent)], ids = intents.map(row => row.orderId)
    if (new Set(ids).size !== ids.length) refuse('INVALID_PAYMENT_INTENT')
    return { ...result, more, paymentOrderId: ids.join(','), paymentAttempt: intents.map(row => row.attempt ?? 1).join(',') }
  },
}

function checkedDestination(intent, value) {
  const destination = value ?? null
  if (destination && (Object.keys(destination).some(k => !['number', 'savings', 'clearing'].includes(k)) ||
      destination.clearing != null && (typeof destination.clearing !== 'string' || !/^\d{4,5}$/.test(destination.clearing)))) refuse('INVALID_PAYMENT_INTENT')
  if (intent.payee.type === 'internal_account' && (!destination || typeof destination.number !== 'string' || !/^\d{4,25}$/.test(destination.number) || typeof destination.savings !== 'boolean')) refuse('TRANSFER_MAPPING_REQUIRED')
  return destination
}
