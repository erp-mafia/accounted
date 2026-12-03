/**
 * What the salary payment panel asks for in place when the payment file
 * would be refused for missing bank details (missing-bank-details.ts).
 */
import { describe, expect, it } from 'vitest'
import { bankFileIdsFix, payingAccountFix } from '@/lib/salary/payment/missing-bank-details'
import { salaryPaymentFileRefusal } from '@/lib/salary/payment/build-payment-file'

describe('payingAccountFix: the IBAN or BIC the paying account lacks, saved on that account', () => {
  const account = { cash_account_id: 'ca-1930' }

  it('asks for the IBAN on the paying account', () => {
    expect(payingAccountFix({ missing: 'iban', account })).toEqual({
      target: 'cash_account',
      cashAccountId: 'ca-1930',
      fields: ['iban'],
    })
  })

  it('asks for the BIC alone when only the bank cannot be told', () => {
    expect(payingAccountFix({ missing: 'bic', account })).toEqual({
      target: 'cash_account',
      cashAccountId: 'ca-1930',
      fields: ['bic'],
    })
  })

  it('asks for nothing when the account can pay or is not known yet', () => {
    expect(payingAccountFix({ missing: null, account })).toBeNull()
    expect(payingAccountFix(undefined)).toBeNull()
    expect(payingAccountFix(null)).toBeNull()
  })

  it('asks for nothing when no cash account answers for the ledger account: it is added in settings', () => {
    expect(payingAccountFix({ missing: 'iban', account: { cash_account_id: null } })).toBeNull()
  })
})

describe('bankFileIdsFix: the bank file ids a refusal names, saved in settings', () => {
  const refusal = (details: Record<string, unknown>) => ({
    code: 'SALARY_RUN_PAYMENT_FILE_MISSING_BANK_DETAILS',
    message: 'x',
    details: { format: 'pain001', ...details },
  })

  it("asks for both of Swedbank's ids when both are empty", () => {
    expect(
      bankFileIdsFix(refusal({ problem: 'swedbank_ids_missing', fields: ['swedbank_signer_id', 'swedbank_corporate_pay_id'] })),
    ).toEqual({ target: 'settings', fields: ['swedbank_signer_id', 'swedbank_corporate_pay_id'] })
  })

  it('asks only for the Swedbank id that is empty', () => {
    expect(bankFileIdsFix(refusal({ problem: 'swedbank_ids_missing', fields: ['swedbank_corporate_pay_id'] }))).toEqual({
      target: 'settings',
      fields: ['swedbank_corporate_pay_id'],
    })
  })

  it("asks for Nordea's Signer ID, and the agreement id beside it when that is empty too", () => {
    expect(bankFileIdsFix(refusal({ problem: 'nordea_signer_id_missing', fields: ['nordea_signer_id'] }))).toEqual({
      target: 'settings',
      fields: ['nordea_signer_id'],
    })
    expect(
      bankFileIdsFix(refusal({ problem: 'nordea_signer_id_missing', fields: ['nordea_agreement_id', 'nordea_signer_id'] })),
    ).toEqual({ target: 'settings', fields: ['nordea_signer_id', 'nordea_agreement_id'] })
    expect(bankFileIdsFix(refusal({ problem: 'nordea_agreement_id_missing', fields: ['nordea_agreement_id'] }))).toEqual({
      target: 'settings',
      fields: ['nordea_agreement_id'],
    })
  })

  it('asks for nothing on an IBAN, BIC or bankgiro refusal (the panel names those) or another code', () => {
    expect(bankFileIdsFix(refusal({ problem: 'iban_missing', field: 'iban' }))).toBeNull()
    expect(bankFileIdsFix(refusal({ problem: 'bankgiro_missing', field: 'bankgiro' }))).toBeNull()
    expect(
      bankFileIdsFix({ code: 'SALARY_RUN_PAYMENT_FILE_EMPLOYEE_BANK_MISSING', details: { problem: 'swedbank_ids_missing', fields: ['swedbank_signer_id'] } }),
    ).toBeNull()
    expect(bankFileIdsFix(null)).toBeNull()
  })

  it('never asks for a column that is not a bank file id', () => {
    expect(bankFileIdsFix(refusal({ problem: 'swedbank_ids_missing', fields: ['iban', 'org_number'] }))).toBeNull()
  })
})

describe('bankFileIdsFix reads the refusal the payment file builder answers', () => {
  it('finds the empty ids in the details salaryPaymentFileRefusal gives every door', () => {
    const refusal = salaryPaymentFileRefusal({
      ok: false,
      code: 'NORDEA_SIGNER_ID_MISSING',
      format: 'pain001',
      details: { fields: ['nordea_signer_id', 'nordea_agreement_id'], message: 'Nordea kräver Signer ID.' },
    })
    expect(refusal?.code).toBe('SALARY_RUN_PAYMENT_FILE_MISSING_BANK_DETAILS')
    expect(bankFileIdsFix({ code: refusal?.code, details: refusal?.details })).toEqual({
      target: 'settings',
      fields: ['nordea_signer_id', 'nordea_agreement_id'],
    })
  })
})
