import { Refusal, allowedBankUrl } from './policy.mjs'
import { NorthmillPaymentGate } from './northmill-payments.mjs'

const ROOT = 'CompanyPortalTransactionalAccountPayAndTransfer'
const refuse = code => { throw new Refusal(code, 409) }
const digits = value => String(value ?? '').replace(/[\s-]/g, '')

/** Native UI driver. The caller must attach the request gate and verify live mappings first. */
export class NorthmillPaymentForm {
  constructor(page, gate, nativeAccounts = []) {
    if (!(gate instanceof NorthmillPaymentGate) || gate.attachedPage !== page) refuse('PAYMENT_GATE_REQUIRED')
    this.page = page; this.gate = gate; this.intent = gate.intent; this.nativeAccounts = nativeAccounts
    this.prepared = false
  }
  assertPage() {
    const url = new URL(this.page.url())
    if (!allowedBankUrl(url.href) || url.pathname !== '/se/foretag/app/portal/transactional/account/pay-and-transfer' ||
        url.searchParams.get('accountId') !== this.intent.accountId || this.gate.attachedPage !== this.page) refuse('PAYMENT_ACCOUNT_MISMATCH')
  }
  field(suffix) { return this.page.getByTestId(`${ROOT}${this.content}${suffix}InputElement`) }
  async date() {
    const field = `${ROOT}${this.content}OtherDataFormPaymentDateField`
    const modal = `${field}DatePickerModal`
    await this.page.getByTestId(field).click()
    const year = this.page.getByTestId(`${modal}YearText`)
    await year.waitFor({ state: 'visible', timeout: 8000 })
    const target = Number(this.intent.executionDate.slice(0, 4))
    let current = Number(await year.innerText())
    if (!Number.isInteger(current) || Math.abs(target - current) > 10) refuse('PAYMENT_DATE_REFUSED')
    for (let step = 0; current !== target && step < 10; step++) {
      await this.page.getByTestId(`${modal}${target > current ? 'Next' : 'Previous'}YearButton`).click()
      current = Number(await year.innerText())
    }
    if (current !== target) refuse('PAYMENT_DATE_REFUSED')
    const [y, m, d] = this.intent.executionDate.split('-').map(Number)
    const day = new Date(y, m - 1, d, 12).toDateString()
    const cell = this.page.getByTestId(`${modal}Day${day}`)
    for (let step = 0; await cell.count() === 0 && step < 24; step++) {
      // The bank virtualizes its calendar. Scroll its own list to mount later months.
      await this.page.getByTestId(`${modal}List`).evaluate(element => { element.scrollTop += 400 })
      await this.page.waitForTimeout(50)
    }
    await cell.scrollIntoViewIfNeeded()
    await cell.click()
    // The bank's shared sticky-button container prefixes the supplied test ID.
    await this.page.getByTestId(`StickyButtons${modal}PrimaryButton`).click()
    await year.waitFor({ state: 'hidden', timeout: 8000 })
  }
  async ownAccount() {
    const target = this.intent.payee
    const accounts = this.nativeAccounts.filter(account => account.accountId !== this.intent.accountId)
    const matches = accounts.map((account, index) => ({ account, index })).filter(({ account }) => account.accountId === target.accountId)
    if (matches.length !== 1) refuse('TRANSFER_BANK_ACCOUNT_NOT_FOUND')
    const { account, index } = matches[0]
    const identifier = account.accountNumber || account.ocrNumber
    if (!identifier || account.accountName !== target.name) refuse('TRANSFER_BANK_ACCOUNT_MISMATCH')
    await this.page.getByTestId(`${ROOT}HeaderRecipientSelector`).click()
    const item = this.page.getByTestId(`${ROOT}InternalAccountsSelectionModalAccountItem${index}`)
    const label = await item.innerText()
    if (!label.includes(target.name) || !digits(label).includes(digits(identifier))) refuse('TRANSFER_BANK_ACCOUNT_MISMATCH')
    // A changed list cannot move money: the transport gate also checks the native destination ID.
    await item.click()
  }
  async prepare() {
    this.assertPage()
    if (this.gate.createStarted) refuse('PAYMENT_ALREADY_ATTEMPTED')
    const payee = this.intent.payee
    const internal = payee.type === 'internal_account'
    const bankAccount = payee.type === 'bank_account'
    this.content = internal ? 'InternalTransferContent' : bankAccount ? 'AccountTransferContent' : 'BgPgTransferContent'
    await this.page.getByTestId(`${ROOT}TopMainTabsBar${internal ? 'internalTransfer' : 'externalTransfer'}`).click()
    if (internal) await this.ownAccount()
    else {
      await this.page.getByTestId(`${ROOT}TopTabsBar${bankAccount ? 'account' : 'bgPg'}`).click()
      if (bankAccount) {
        await this.field('RecipientFormClearingNumberField').fill(payee.clearing)
        await this.field('RecipientFormAccountNumberField').fill(payee.account)
        await this.field('RecipientFormRecipientNameField').fill(payee.name)
      } else await this.field('RecipientFormBgPgNumberField').fill(payee.number)
    }
    const ore = this.intent.amountOre
    await this.field('AmountInputFormAmountField').fill(`${Math.trunc(ore / 100)},${String(ore % 100).padStart(2, '0')}`)
    await this.date()
    const message = this.field('OtherDataFormMessageField'), ocr = this.field('OtherDataFormOcrField')
    if (internal || bankAccount) await message.fill(this.intent.reference.value)
    else {
      // The bank decides whether this giro requires OCR. An OCR may also be carried as the
      // message where it does not; a free-text reference must never be guessed into OCR.
      await this.page.waitForFunction(({ ocrId, messageId }) => [ocrId, messageId].some(id => {
        const element = document.querySelector(`[data-testid="${id}"]`)
        return element && !element.disabled && element.getBoundingClientRect().height > 0
      }), { ocrId: `${ROOT}${this.content}OtherDataFormOcrFieldInputElement`, messageId: `${ROOT}${this.content}OtherDataFormMessageFieldInputElement` }, { timeout: 12000 })
      if (await ocr.isVisible() && await ocr.isEnabled()) {
        if (this.intent.reference.type !== 'ocr') refuse('PAYMENT_OCR_REQUIRED')
        await ocr.fill(this.intent.reference.value)
      } else await message.fill(this.intent.reference.value)
    }
    await this.field('OtherDataFormNoteField').fill('')
    this.assertPage()
    this.prepared = true
    return { prepared: true, bankRequestSent: false }
  }
  async submitForSigning() {
    this.assertPage()
    if (!this.prepared || !this.gate.approved || this.gate.createStarted) refuse('PAYMENT_APPROVAL_REQUIRED')
    // The exact outgoing document/amount/date/account/reference is checked and claimed on disk.
    // This method is not exposed by the read-only inspection HTTP routes.
    await this.page.getByTestId(`${ROOT}${this.content}ActionsSignButton`).click()
  }
}
