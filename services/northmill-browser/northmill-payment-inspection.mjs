import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NorthmillAdapter } from './northmill.mjs'
import { Refusal, allowedBankUrl } from './policy.mjs'
import { matchesPaymentDocument, northmillGraphqlUrl } from './northmill-payments.mjs'

/** Read the real form after login; no create, sign, save, delete or cancel mutation may pass. */
export function inspectionRequestAllowed(body) {
  if (!body || Array.isArray(body) || typeof body.query !== 'string' || body.extensions) return false
  if (/^\s*query\b/.test(body.query) && !/\bmutation\b/.test(body.query)) return true
  return body.operationName === 'bankAccounts_validateNumber' && matchesPaymentDocument(body.operationName, body.query)
}

export class NorthmillInspectionAdapter {
  constructor(chromium) { this.bank = new NorthmillAdapter(chromium) }
  async open(organizationNumber, options) {
    return new InspectionPage(await this.bank.open(organizationNumber, options))
  }
}

export class InspectionPage {
  constructor(bank) { this.bank = bank; this.page = bank.page; this.inspected = false }
  async status() {
    if (this.inspected) return { state: 'accounts', actions: [], canExport: false, inspectionReady: true }
    const status = await this.bank.status()
    return { ...status, canExport: false }
  }
  screen() { return this.bank.screen() }
  sameDevice() { return this.bank.sameDevice() }
  close() { return this.bank.close() }
  async action(input) {
    if (this.inspected || input?.type !== 'navigate') throw new Refusal('INVALID_ACTION')
    return this.bank.action(input)
  }
  async autoInspect() {
    // Reuse the statement's verified org number and exact chosen account before entering payments.
    const file = await this.bank.autoExport()
    if (!file) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    const source = new URL(this.page.url())
    const accountId = source.searchParams.get('accountId')
    if (!allowedBankUrl(source.href) || !accountId || !/^[a-zA-Z0-9-]{1,100}$/.test(accountId)) throw new Refusal('ACCOUNT_MISMATCH', 409)
    await this.page.route('https://bff-api.web.prod.northmill.tech/**', async route => {
      const request = route.request()
      if (request.method() === 'OPTIONS') return route.continue()
      let permitted = false
      let operation = null
      try {
        const body = request.postDataJSON()
        operation = typeof body?.operationName === 'string' && /^\w{1,100}$/.test(body.operationName) ? body.operationName : null
        permitted = northmillGraphqlUrl(request.url(), body?.operationName) &&
          request.method() === 'POST' && inspectionRequestAllowed(body)
      } catch { /* Invalid requests stay blocked. */ }
      if (permitted) return route.fallback()
      console.warn('Northmill inspection refused bank request', { operation })
      return route.fulfill({ status: 403, contentType: 'application/json',
        body: JSON.stringify({ errors: [{ message: 'PAYMENT_INSPECTION_READ_ONLY' }] }) })
    })
    const destination = new URL('/se/foretag/app/portal/transactional/account/pay-and-transfer', source.origin)
    destination.searchParams.set('accountId', accountId)
    await this.page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    await this.page.getByTestId('CompanyPortalTransactionalAccountPayAndTransfer').waitFor({ state: 'visible', timeout: 25_000 })
    await this.page.getByTestId('CompanyPortalTransactionalAccountPayAndTransferTopTabsBar')
      .getByText('Bankgiro/Plusgiro', { exact: true }).click({ timeout: 10_000 })
    this.inspected = true
    const directory = process.env.BANK_FETCH_DEBUG_DIR
    if (directory) {
      // Private dev diagnostics only. No cookies, headers, tokens, input values or API bodies.
      const outline = await this.page.locator('input,button,[role="button"],[data-testid]').evaluateAll(elements => elements.map(el => ({
        tag: el.tagName, testId: el.getAttribute('data-testid'), type: el.getAttribute('type'),
        label: el.getAttribute('aria-label'), placeholder: el.getAttribute('placeholder'),
      })))
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      await writeFile(join(directory, `northmill-payment-inspection-${stamp}.json`), JSON.stringify(outline, null, 2), { mode: 0o600 })
    }
  }
}

export const connector = {
  id: 'northmill-payment-inspection', Adapter: NorthmillInspectionAdapter, fileType: 'csv',
  parseOptions(body) {
    if (Object.keys(body).some(key => key !== 'accountNumber') || typeof body.accountNumber !== 'string' || !/^\d{4,12}$/.test(body.accountNumber)) throw new Refusal('ACCOUNT_NUMBER_REQUIRED')
    return { accountNumber: body.accountNumber }
  },
}
