import { connector as northmill } from './northmill.mjs'

/**
 * Every site the worker can log in to. A new bank is one module exporting a `connector`:
 *   { id, Adapter (open(organizationNumber, options) → a SitePage), fileType: 'csv' | 'json',
 *     parseOptions(body) → the options its Adapter takes (refuses anything else) }
 * and one line here. Its page implements status(), action(input) and may expose autoExport().
 * Everything else (sessions, BankID on the same device, screenshots, downloads, the HTTP
 * contract) is shared.
 */
export const CONNECTORS = Object.freeze(Object.fromEntries([northmill].map(c => [c.id, c])))

export function adaptersFor(chromium) {
  return Object.fromEntries(Object.values(CONNECTORS).map(c => [c.id, new c.Adapter(chromium)]))
}
