import { randomUUID } from 'node:crypto'
import { Refusal, TTL_MS } from './policy.mjs'

const RESULTS_MS = 30 * 60_000
const attemptOf = options => options.paymentAttempt ?? options.intent?.attempt ?? 1

/** Browser state stays in memory. IDs alone never authorize access. */
export class Sessions {
  constructor(adapters, { ttl = TTL_MS, max = 4, now = Date.now } = {}) {
    // A single adapter is the original Northmill-only worker.
    this.adapters = typeof adapters?.open === 'function' ? { northmill: adapters } : adapters
    this.ttl = ttl; this.max = max; this.now = now; this.rows = new Map()
    // Cancelled while their browser was still opening: owner by session id, until that browser has closed.
    this.closing = new Map()
    // Signed payments' outcomes after their login closed: owner, expiry and results by session id.
    this.finished = new Map()
  }
  async create(owner, organizationNumber, bank = 'northmill', options = {}) {
    await this.sweep()
    const adapter = Object.hasOwn(this.adapters, bank) ? this.adapters[bank] : null
    if (!adapter) throw new Refusal('UNKNOWN_BANK')
    const sameTask = row => row.bank === bank && row.paymentOrderId === options.paymentOrderId && row.paymentAttempt === attemptOf(options)
    let existing = [...this.rows.values()].find(row => row.owner === owner)
    if (existing && !sameTask(existing)) {
      if (existing.bank !== bank) throw new Refusal('SESSION_ACTIVE', 409)
      if (existing.state === 'failed') await this.remove(existing.id, owner)
      else return this.handOver(existing, options)
      // Another request may have started a session while the failed one closed.
      existing = [...this.rows.values()].find(row => row.owner === owner)
      if (existing && !sameTask(existing)) throw new Refusal('SESSION_ACTIVE', 409)
    }
    if (existing) return this.public(existing)
    // A cancelled start still has Chromium opening: one browser per owner, and it counts against max.
    if ([...this.closing.values()].includes(owner)) throw new Refusal('BUSY', 409)
    if (this.rows.size + this.closing.size >= this.max) throw new Refusal('CAPACITY', 429)
    const row = { id: randomUUID(), owner, bank, paymentOrderId: options.paymentOrderId, paymentAttempt: attemptOf(options), expiresAt: this.now() + this.ttl, state: 'starting', busy: false }
    this.rows.set(row.id, row)
    // Reserve before opening Chromium, including concurrent requests by the same owner.
    row.opening = adapter.open(organizationNumber, options).then(async browser => {
      if (!this.rows.has(row.id)) { await browser.close(); return }
      row.browser = browser; row.state = 'login'
    }).catch(() => { row.state = 'failed'; row.error = 'BANK_UNAVAILABLE' })
    return this.public(row)
  }
  /**
   * Continue in the owner's open bank login with another task. The session gets a new id, so
   * whatever still holds the old one sees it as gone and can never reach the new task.
   */
  async handOver(row, options) {
    const { id, owner } = row
    const until = this.now() + 15_000
    while (row.busy && this.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 100))
      row = this.get(id, owner)
    }
    const results = row.browser?.results?.()
    if (row.busy || !row.browser || typeof row.browser.handOver !== 'function' || !row.browser.handOver(options)) throw new Refusal('SESSION_ACTIVE', 409)
    this.rows.delete(id)
    this.keepResults(id, owner, results)
    const next = { id: randomUUID(), owner, bank: row.bank, paymentOrderId: options.paymentOrderId, paymentAttempt: attemptOf(options),
      expiresAt: this.now() + this.ttl, state: 'login', busy: false, browser: row.browser, opening: row.opening }
    this.rows.set(next.id, next)
    return this.public(next)
  }
  get(id, owner) {
    const row = this.rows.get(id)
    if (!row || row.owner !== owner) throw new Refusal('NOT_FOUND', 404)
    if (row.expiresAt <= this.now()) { void this.remove(id, owner); throw new Refusal('EXPIRED', 410) }
    return row
  }
  public(row) {
    return { id: row.id, bank: row.bank, expiresAt: new Date(row.expiresAt).toISOString(), state: row.state,
      ...(row.error ? { error: row.error } : {}),
      // Which payments the login is for.
      ...(row.paymentOrderId ? { task: row.paymentOrderId } : {}),
      // Adding an account: the accounts to pick from, then the exported statement's own account.
      ...(row.state === 'choose' && row.choices ? { choices: row.choices } : {}),
      ...(row.statementAccount ? { statementAccount: row.statementAccount } : {}) }
  }
  async use(id, owner, fn, { wait = 0 } = {}) {
    let row = this.get(id, owner)
    // A user's action waits for a running status poll instead of failing as BUSY.
    const until = this.now() + wait
    while (wait > 0 && row.busy && this.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 100))
      row = this.get(id, owner)
    }
    if (row.busy || row.state === 'starting') throw new Refusal('BUSY', 409)
    if (!row.browser) throw new Refusal('BANK_UNAVAILABLE', 502)
    row.busy = true
    try { return await fn(row) } finally { row.busy = false }
  }
  async remove(id, owner) {
    const row = this.rows.get(id)
    if (!row || row.owner !== owner) throw new Refusal('NOT_FOUND', 404)
    this.rows.delete(id)
    if (!row.browser && row.opening) {
      // Still opening: the slot stays taken until the opening settles and closes its browser
      // (the open handler closes it once the row is gone), so start/cancel cannot pass max.
      this.closing.set(id, row.owner)
      void row.opening.finally(() => { this.closing.delete(id) })
    }
    await row.browser?.close().catch(() => {})
    row.file = undefined
  }
  keepResults(id, owner, results) {
    if (results && Object.keys(results).length) this.finished.set(id, { owner, results, expiresAt: this.now() + RESULTS_MS })
  }
  /** A signed payment's outcome after its login closed or moved on. */
  result(id, owner, orderId) {
    const row = this.finished.get(id)
    if (!row || row.owner !== owner || row.expiresAt <= this.now() || !Object.hasOwn(row.results, orderId)) return null
    return row.results[orderId]
  }
  /** Close whatever login the owner has open, and wait for its browser to be gone. */
  async removeAll(owner) {
    const rows = [...this.rows.values()].filter(row => row.owner === owner)
    for (const row of rows) this.keepResults(row.id, owner, row.browser?.results?.())
    await Promise.all(rows.map(row => this.remove(row.id, owner)))
    await Promise.race([Promise.all(rows.map(row => row.opening)), new Promise(resolve => setTimeout(resolve, 15_000).unref())])
  }
  /** Expired logins go, and so do those whose BankID signing is finished: nobody can reach them after the dialog has closed. */
  async tidy() {
    await this.sweep()
    for (const [id, row] of this.finished) if (row.expiresAt <= this.now()) this.finished.delete(id)
    await Promise.all([...this.rows.values()].filter(row => !row.busy && typeof row.browser?.followSigning === 'function').map(async row => {
      const done = await this.use(row.id, row.owner, active => active.browser.followSigning(this.now())).catch(() => false)
      if (!done || row.busy || this.rows.get(row.id) !== row) return
      this.keepResults(row.id, row.owner, row.browser.results())
      await this.remove(row.id, row.owner)
    }))
  }
  async sweep() {
    await Promise.all([...this.rows.values()].filter(row => row.expiresAt <= this.now()).map(row => this.remove(row.id, row.owner)))
  }
  async close() { await Promise.all([...this.rows.values()].map(row => this.remove(row.id, row.owner))) }
}
