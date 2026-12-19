import { connector as northmill } from './northmill.mjs'
import { connector as avanza } from './avanza.mjs'
import { connector as hallon } from './hallon.mjs'
import { connector as tele2 } from './tele2.mjs'
import { connector as payment } from './northmill-payment-session.mjs'
import { connector as inspection } from './northmill-payment-inspection.mjs'

/**
 * Every site the worker can log in to. A new bank is one module exporting a `connector`:
 *   { id, Adapter (open(organizationNumber, options) → a SitePage), fileType: 'csv' | 'json',
 *     parseOptions(body) → the options its Adapter takes (refuses anything else) }
 * and one line here. Its page implements status(), action(input) and, for a bank statement,
 * may expose autoExport(), listAccounts()/discoverMode, balance, accountNumber and
 * statementAccount(file). Everything else (sessions, BankID on the same device, screenshots,
 * downloads, the HTTP contract) is shared.
 */
export const CONNECTORS = Object.freeze(Object.fromEntries([northmill, avanza, hallon, tele2, inspection, payment].map(c => [c.id, c])))

export function adaptersFor(chromium) {
  return Object.fromEntries(Object.values(CONNECTORS).map(c => [c.id, new c.Adapter(chromium)]))
}
