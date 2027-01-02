import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { NorthmillPaymentGate, installPaymentGate, paymentDigest } from './northmill-payments.mjs'
import { NorthmillPaymentForm } from './northmill-payment-form.mjs'

const root = 'CompanyPortalTransactionalAccountPayAndTransfer'
const content = `${root}AccountTransferContent`
const modal = `${content}OtherDataFormPaymentDateFieldDatePickerModal`
const intent = () => ({ companyId: '11111111-1111-4111-8111-111111111111', orderId: '22222222-2222-4222-8222-222222222222', organizationNumber: '5566778899',
  accountId: 'source-bank-id', amountOre: 100001, executionDate: '2026-12-15', debtorMapping: { cashAccountId: '33333333-3333-4333-8333-333333333333', ledgerAccount: '1930' },
  payee: { type: 'bank_account', clearing: '1234', account: '1234567', name: 'Fixture recipient' }, reference: { type: 'message', value: 'Fixture transfer' } })
function makeGate() { return new NorthmillPaymentGate(intent(), { claim: async () => {} }, { organizationNumber: '5566778899', accountId: 'source-bank-id' }) }

test('form driver requires an attached transport gate before touching the page', () => {
  assert.throws(() => new NorthmillPaymentForm({}, makeGate()), /PAYMENT_GATE_REQUIRED/)
})

test('real Chromium: prepares external transfer fields and date, and requires review before submitting', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    // Every document is served locally; the fixture has no bank/network side effects.
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
      <button data-testid="${root}TopMainTabsBarexternalTransfer">External</button>
      <button data-testid="${root}TopTabsBaraccount">Account</button>
      ${['RecipientFormClearingNumberField', 'RecipientFormAccountNumberField', 'RecipientFormRecipientNameField', 'AmountInputFormAmountField', 'OtherDataFormMessageField', 'OtherDataFormNoteField']
        .map(suffix => `<input data-testid="${content}${suffix}InputElement">`).join('')}
      <button data-testid="${content}OtherDataFormPaymentDateField" onclick="document.querySelector('#calendar').hidden=false">Date</button>
      <div id="calendar" hidden><span data-testid="${modal}YearText">2026</span>
        <button data-testid="${modal}DayTue Dec 15 2026">15</button>
        <button data-testid="StickyButtons${modal}PrimaryButton" onclick="document.querySelector('#calendar').hidden=true">Use date</button>
      </div>
      <button data-testid="${content}ActionsSignButton" onclick="window.fixtureSubmitted=true">Sign</button>` }))
    await page.goto('https://www.northmill.com/se/foretag/app/portal/transactional/account/pay-and-transfer?accountId=source-bank-id')
    const gate = makeGate()
    await installPaymentGate(page, gate)
    const driver = new NorthmillPaymentForm(page, gate)
    assert.deepEqual(await driver.prepare(), { prepared: true, bankRequestSent: false })
    assert.equal(await page.getByTestId(`${content}AmountInputFormAmountFieldInputElement`).inputValue(), '1000,01')
    assert.equal(await page.getByTestId(`${content}RecipientFormAccountNumberFieldInputElement`).inputValue(), '1234567')
    assert.equal(await page.evaluate(() => Boolean(window.fixtureSubmitted)), false)
    await assert.rejects(driver.submitForSigning(), /PAYMENT_APPROVAL_REQUIRED/)
    gate.approve(paymentDigest(intent()))
    await driver.submitForSigning()
    assert.equal(await page.evaluate(() => Boolean(window.fixtureSubmitted)), true)
    // A changed source, even on the real bank's origin, is refused.
    await page.goto('https://www.northmill.com/se/foretag/app/portal/transactional/account/pay-and-transfer?accountId=other')
    await assert.rejects(driver.prepare(), /PAYMENT_ACCOUNT_MISMATCH/)
  } finally { await browser.close() }
})
