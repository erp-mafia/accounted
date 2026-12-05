import { randomUUID } from 'node:crypto'
import { Refusal, TTL_MS } from './policy.mjs'

/** Browser state stays in memory. IDs alone never authorize access. */
export class Sessions {
  constructor(adapters, { ttl = TTL_MS, max = 4, now = Date.now } = {}) {
    // A single adapter is the original Northmill-only worker.
    this.adapters = typeof adapters?.open === 'function' ? { northmill: adapters } : adapters
    this.ttl = ttl; this.max = max; this.now = now; this.rows = new Map()
    // Cancelled while their browser was still opening: owner by session id, until that browser has closed.
    this.closing = new Map()
  }
  async create(owner, organizationNumber, bank = 'northmill', options = {}) {
    await this.sweep()
    const adapter = Object.hasOwn(this.adapters, bank) ? this.adapters[bank] : null
    if (!adapter) throw new Refusal('UNKNOWN_BANK')
    const existing = [...this.rows.values()].find(row => row.owner === owner)
    if (existing) {
      if (existing.bank !== bank) throw new Refusal('SESSION_ACTIVE', 409)
      return this.public(existing)
    }
    // A cancelled start still has Chromium opening: one browser per owner, and it counts against max.
    if ([...this.closing.values()].includes(owner)) throw new Refusal('BUSY', 409)
    if (this.rows.size + this.closing.size >= this.max) throw new Refusal('CAPACITY', 429)
    const row = { id: randomUUID(), owner, bank, expiresAt: this.now() + this.ttl, state: 'starting', busy: false }
    this.rows.set(row.id, row)
    // Reserve before opening Chromium, including concurrent requests by the same owner.
    row.opening = adapter.open(organizationNumber, options).then(async browser => {
      if (!this.rows.has(row.id)) { await browser.close(); return }
      row.browser = browser; row.state = 'login'
    }).catch(() => { row.state = 'failed'; row.error = 'BANK_UNAVAILABLE' })
    return this.public(row)
  }
  get(id, owner) {
    const row = this.rows.get(id)
    if (!row || row.owner !== owner) throw new Refusal('NOT_FOUND', 404)
    if (row.expiresAt <= this.now()) { void this.remove(id, owner); throw new Refusal('EXPIRED', 410) }
    return row
  }
  public(row) {
    return { id: row.id, bank: row.bank, expiresAt: new Date(row.expiresAt).toISOString(), state: row.state,
      ...(row.error ? { error: row.error } : {}) }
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
  async sweep() {
    await Promise.all([...this.rows.values()].filter(row => row.expiresAt <= this.now()).map(row => this.remove(row.id, row.owner)))
  }
  async close() { await Promise.all([...this.rows.values()].map(row => this.remove(row.id, row.owner))) }
}
