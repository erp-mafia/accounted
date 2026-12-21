/**
 * A bank account is changed in one place: Pengar → Konton och saldo
 * (/accounts). There it is renamed, made the primary, switched off or on and
 * removed. The settings pages that need bank accounts for their own purpose
 * show them and link there: Bokföring keeps the voucher series per account,
 * Fakturor what each account prints, Löner and Betalningar via banken which
 * account pays. The writes themselves are unchanged (the same routes).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BANK_ACCOUNTS_HOME_HREF } from '@/lib/cash-accounts/home'

const root = process.cwd()
const read = (path: string) => readFileSync(join(root, path), 'utf8')

const overview = read('src/components/accounts/AccountsOverview.tsx')
const actions = read('src/components/accounts/use-bank-account-actions.ts')
const series = read('src/components/settings/VoucherSeriesPerCashAccountForm.tsx')
const invoicing = read('src/components/settings/InvoicePaymentAccountsSettings.tsx')
const salary = read('src/components/settings/sections/SalarySettingsContent.tsx')
const bankPayments = read('src/components/settings/sections/BankPaymentsSettingsContent.tsx')
const salaryPanel = read('src/components/salary/PaymentFilePanel.tsx')

describe('the bank accounts have one home', () => {
  it('is Konton och saldo', () => {
    expect(BANK_ACCOUNTS_HOME_HREF).toBe('/accounts')
  })

  it('makes primary, switches off and renames there, through the same routes as before', () => {
    expect(actions).toContain('`/api/cash-accounts/${account.id}/primary`')
    expect(actions).toContain('JSON.stringify({ enabled: next })')
    expect(overview).toContain("tRemove('per_account_make_primary')")
    expect(overview).toContain("t('row_switch_off')")
    expect(overview).toContain("t('row_rename')")
    expect(overview).toContain('<SwitchedOffBankAccounts')
    expect(overview).toContain('<RenameCashAccountDialog')
  })

  it('never offers to switch off the primary or an account a bank connection holds', () => {
    expect(overview).toContain('!cashAccount.is_primary && !isHeldByBank(cashAccount)')
  })

  it('leaves Bokföring the voucher series, the primary as a value and a link', () => {
    expect(series).not.toMatch(/\/primary`|enabled: next|RemoveCashAccountDialog|per_account_make_primary|<Switch\b/)
    expect(series).toContain("t('per_account_primary_label')")
    expect(series).toContain('href={BANK_ACCOUNTS_HOME_HREF}')
  })

  it('leaves Fakturor what each account prints, without a second name field', () => {
    expect(invoicing).not.toContain('id={`payee-${account.id}-name`}')
    expect(invoicing).toContain('const { name: _name, ...payee } = payeeBody(form)')
    expect(invoicing).toContain('href={BANK_ACCOUNTS_HOME_HREF}')
  })

  it('sends Löner, the salary payment file and Betalningar via banken there to change the account', () => {
    expect(salary).toContain('<Link href={BANK_ACCOUNTS_HOME_HREF} className={QUIET_LINK_CLASS}>\n              {t(\'paying_account_change\')}')
    expect(salaryPanel).toContain('<Link href={BANK_ACCOUNTS_HOME_HREF} className={QUIET_LINK_CLASS}>\n                  {t(\'pays_from_change\')}')
    expect(bankPayments).toContain('href={BANK_ACCOUNTS_HOME_HREF}')
  })
})
