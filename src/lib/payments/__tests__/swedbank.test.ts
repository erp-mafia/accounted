import { describe, expect, it } from 'vitest'
import { PayeeAccountError } from '@/lib/payments/bank-account'
import {
  bankPaymentAccountProblem,
  employeeAccountWarning,
  isSwedbankBic,
  isSwedbankCompany,
  normalizeSwedbankId,
  resolveSwedbankFileIds,
  SWEDBANK_CORPORATE_PAY_ID_PATTERN,
  SWEDBANK_SIGNER_ID_PATTERN,
  swedbankClearingMissesFifthDigit,
  swedbankCreditorAccount,
  swedbankIso2PaysPayee,
} from '../swedbank'

describe('isSwedbankBic', () => {
  it('reads the bank part of the BIC: case, whitespace and branch code do not matter', () => {
    for (const bic of ['SWEDSESS', 'swedsess', ' SWEDSESS ', 'SWEDSESSXXX', 'SWED SESS']) {
      expect(isSwedbankBic(bic), bic).toBe(true)
    }
  })

  it('is false for every other bank and for no BIC', () => {
    for (const bic of ['HANDSESS', 'ESSESESS', 'NDEASESS', 'DABASESX', 'SWEDSES', '', null, undefined]) {
      expect(isSwedbankBic(bic), String(bic)).toBe(false)
    }
  })
})

describe('isSwedbankCompany', () => {
  it('trusts a saved BIC first', () => {
    expect(isSwedbankCompany({ bic: 'SWEDSESS', clearing_number: '6000' })).toBe(true)
    expect(isSwedbankCompany({ bic: 'HANDSESS', clearing_number: '8327' })).toBe(false)
  })

  it('derives the bank from the clearing number when no BIC is saved: Swedbank 7xxx and the savings banks 8xxx', () => {
    expect(isSwedbankCompany({ bic: null, clearing_number: '7889' })).toBe(true)
    expect(isSwedbankCompany({ bic: '', clearing_number: '8327-9' })).toBe(true)
    expect(isSwedbankCompany({ bic: null, clearing_number: '6000' })).toBe(false)
  })

  it('falls back to the bank name', () => {
    expect(isSwedbankCompany({ bank_name: 'Swedbank' })).toBe(true)
    expect(isSwedbankCompany({ bank_name: 'Handelsbanken' })).toBe(false)
    expect(isSwedbankCompany({})).toBe(false)
  })
})

describe('normalizeSwedbankId and the documented formats', () => {
  it('drops spaces and hyphens and upper-cases what was typed', () => {
    expect(normalizeSwedbankId('123456789-ori-0001')).toBe('123456789ORI0001')
    expect(normalizeSwedbankId(' 123456789 CPO 0001 ')).toBe('123456789CPO0001')
  })

  it('matches the MIG 2.0 examples and refuses an org number or a swapped id', () => {
    expect(SWEDBANK_SIGNER_ID_PATTERN.test('123456789ORI0001')).toBe(true)
    expect(SWEDBANK_CORPORATE_PAY_ID_PATTERN.test('123456789CPO0001')).toBe(true)
    expect(SWEDBANK_SIGNER_ID_PATTERN.test('5566778899')).toBe(false)
    expect(SWEDBANK_SIGNER_ID_PATTERN.test('123456789CPO0001')).toBe(false)
    expect(SWEDBANK_CORPORATE_PAY_ID_PATTERN.test('123456789ORI0001')).toBe(false)
  })
})

describe('resolveSwedbankFileIds', () => {
  const ids = { swedbank_signer_id: '123456789ORI0001', swedbank_corporate_pay_id: '123456789CPO0001' }

  it('asks nothing of a debtor at another bank, stored ids or not', () => {
    expect(resolveSwedbankFileIds('HANDSESS', ids)).toEqual({ ok: true, ids: null })
    expect(resolveSwedbankFileIds('ESSESESS', null)).toEqual({ ok: true, ids: null })
  })

  it('hands a Swedbank debtor both ids', () => {
    expect(resolveSwedbankFileIds('SWEDSESS', ids)).toEqual({
      ok: true,
      ids: { signerId: '123456789ORI0001', corporatePayId: '123456789CPO0001' },
    })
  })

  it('is not ok for a Swedbank debtor missing either id: Swedbank refuses such a file', () => {
    expect(resolveSwedbankFileIds('SWEDSESS', null)).toEqual({ ok: false })
    expect(resolveSwedbankFileIds('SWEDSESS', { swedbank_signer_id: '123456789ORI0001' })).toEqual({ ok: false })
    expect(resolveSwedbankFileIds('swedsess', { ...ids, swedbank_corporate_pay_id: '  ' })).toEqual({ ok: false })
  })
})

describe('swedbankCreditorAccount', () => {
  it('keeps the separate form for a 4-digit clearing that does not start with 8', () => {
    expect(swedbankCreditorAccount('Anna', '6000', '123456789')).toEqual({ memberId: '6000', accountId: '123456789' })
    expect(swedbankCreditorAccount('Sven', '7889', '3960210')).toEqual({ memberId: '7889', accountId: '3960210' })
  })

  it('writes a 5-digit 8xxxx clearing as MmbId 8CCCC and a 15-digit BBAN, the Validex example', () => {
    expect(swedbankCreditorAccount('Karl', '8901-1', '914 616 842-3')).toEqual({
      memberId: '89011',
      accountId: '890119146168423',
    })
  })

  it('zero-fills a short account to 15 digits', () => {
    expect(swedbankCreditorAccount('Karl', '89112', '4245210')).toEqual({
      memberId: '89112',
      accountId: '891120004245210',
    })
  })

  it('derives the fifth clearing digit (mod 10) when the clearing is stored with four digits', () => {
    expect(swedbankCreditorAccount('Karl', '8901', '9146168423')).toEqual({
      memberId: '89011',
      accountId: '890119146168423',
    })
  })

  it('writes the fifth digit once when the account stored beside a four-digit clearing leads with it', () => {
    // "8327-9 123456782" read from free text or an import is stored as 8327 and 9123456782.
    const typed = swedbankCreditorAccount('Karl', '83279', '123456782')
    expect(typed).toEqual({ memberId: '83279', accountId: '832790123456782' })
    expect(swedbankCreditorAccount('Karl', '8327', '9123456782')).toEqual(typed)
    expect(swedbankCreditorAccount('Karl', '8327', '9-123 456 782')).toEqual(typed)
    // The whole number in the account field, clearing included.
    expect(swedbankCreditorAccount('Karl', '8327', '83279123455')).toEqual(swedbankCreditorAccount('Karl', '83279', '123455'))
  })

  it('keeps the account whole where its check digit does not say that it leads with the fifth digit', () => {
    // 9123456783 passes its own check digit, and 123456783 does not.
    expect(swedbankCreditorAccount('Karl', '8327', '9123456783')).toEqual({ memberId: '83279', accountId: '832799123456783' })
    // Neither 9123456789 nor 123456789 passes.
    expect(swedbankCreditorAccount('Karl', '8327', '9123456789')).toEqual({ memberId: '83279', accountId: '832799123456789' })
  })

  it('writes the same account for a fifth digit that is zero, in the account or not', () => {
    // The mod 10 check digit of 8303 is 0, and the account is zero-filled.
    const typed = swedbankCreditorAccount('Karl', '83030', '123456782')
    expect(typed.accountId).toBe('830300123456782')
    expect(swedbankCreditorAccount('Karl', '8303', '0123456782')).toEqual(typed)
    expect(swedbankCreditorAccount('Karl', '8303', '123456782')).toEqual(typed)
  })

  it('refuses an account no file can carry, naming the payee', () => {
    expect(() => swedbankCreditorAccount('Eva', '12', '1')).toThrow(PayeeAccountError)
  })
})

describe('swedbankIso2PaysPayee', () => {
  // crm#1156: Swedbank's ISO 2.0 service pays bank account to bank account only.
  it('pays to a bank account and to no bankgiro or plusgiro number', () => {
    expect(swedbankIso2PaysPayee('bank_account')).toBe(true)
    expect(swedbankIso2PaysPayee('bankgiro')).toBe(false)
    expect(swedbankIso2PaysPayee('plusgiro')).toBe(false)
  })
})

describe('swedbankClearingMissesFifthDigit', () => {
  it('is a four-digit clearing starting with 8, paid from a bank Swedbank names as taking all five digits', () => {
    for (const bic of ['HANDSESS', 'NDEASESS', 'ESSESESS', 'ELLFSESS', 'SWEDSESS', 'handsess', 'ESSESESSXXX']) {
      expect(swedbankClearingMissesFifthDigit('8327', '1234567890', bic), bic).toBe(true)
    }
    expect(swedbankClearingMissesFifthDigit(' 83-27 ', '123 456 789', 'HANDSESS')).toBe(true)
  })

  it('is never a five-digit clearing, a clearing of another bank, or a payer the page does not name', () => {
    expect(swedbankClearingMissesFifthDigit('83279', '1234567890', 'HANDSESS')).toBe(false)
    expect(swedbankClearingMissesFifthDigit('8327-9', '1234567890', 'HANDSESS')).toBe(false)
    expect(swedbankClearingMissesFifthDigit('6000', '1234567890', 'HANDSESS')).toBe(false)
    expect(swedbankClearingMissesFifthDigit('7000', '1234567890', 'NDEASESS')).toBe(false)
    // Danske Bank takes the first four digits; the rest are not judged.
    for (const bic of ['DABASESX', 'LUNADK2B', null, '']) {
      expect(swedbankClearingMissesFifthDigit('8327', '1234567890', bic), String(bic)).toBe(false)
    }
    expect(swedbankClearingMissesFifthDigit(null, '1234567890', 'HANDSESS')).toBe(false)
    // "8327-9 123456789" split as clearing 8327 and account 9123456789: the fifth digit (9, mod 10 of 8327) leads the account.
    expect(swedbankClearingMissesFifthDigit('8327', '9123456789', 'HANDSESS')).toBe(false)
    expect(swedbankClearingMissesFifthDigit('8327', '9-123 456 789', 'ESSESESS')).toBe(false)
    // Typed with the clearing repeated in front: the account itself still leads with the fifth digit.
    expect(swedbankClearingMissesFifthDigit('8327', '83279123455', 'HANDSESS')).toBe(false)
    expect(swedbankClearingMissesFifthDigit('8327', '83271234567', 'HANDSESS')).toBe(true)
  })

  it('tells an account that happens to start with the fifth digit from one that carries it, by the check digit', () => {
    // 9123456783 passes mod 10 as it stands: it is the whole account, and 8327 still misses its 9.
    for (const bic of ['SWEDSESS', 'HANDSESS']) {
      expect(swedbankClearingMissesFifthDigit('8327', '9123456783', bic), bic).toBe(true)
      expect(swedbankClearingMissesFifthDigit('83279', '9123456783', bic), bic).toBe(false)
      // 123456782 passes without the leading 9: the 9 is the clearing's.
      expect(swedbankClearingMissesFifthDigit('8327', '9123456782', bic), bic).toBe(false)
    }
    // A fifth digit of 0 reads the same either way: the account is the same number with or without it.
    expect(swedbankClearingMissesFifthDigit('8303', '0123456782', 'SWEDSESS')).toBe(false)
  })
})

describe('bankPaymentAccountProblem: what a payment is refused for when it is prepared', () => {
  it('is the account itself first, then the clearing digit the paying bank needs, and nothing for an account it takes', () => {
    expect(bankPaymentAccountProblem('123', '1234567', 'HANDSESS')).toBe('clearing_format')
    expect(bankPaymentAccountProblem('8327', '123', 'HANDSESS')).toBe('account_format')
    expect(bankPaymentAccountProblem('8327', '1234567890', 'HANDSESS')).toBe('clearing_fifth_digit')
    expect(bankPaymentAccountProblem('83279', '1234567890', 'HANDSESS')).toBeNull()
    // The same rule as the signing's: a payer that takes the first four digits is not refused.
    expect(bankPaymentAccountProblem('8327', '1234567890', 'DABASESX')).toBeNull()
  })

  it('is an account with more digits than its bank uses, whichever bank pays', () => {
    for (const bic of ['NDEASESS', 'HANDSESS', 'LUNADK2B', null]) {
      // Handelsbanken has nine digits: a zero in front makes ten.
      expect(bankPaymentAccountProblem('6000', '0123456789', bic), String(bic)).toBe('account_too_long')
      expect(bankPaymentAccountProblem('6000', '123 456 789', bic), String(bic)).toBeNull()
    }
    expect(bankPaymentAccountProblem('5000', '01234567', 'ESSESESS')).toBe('account_too_long')
    // Typed with the clearing in front: the account itself has seven digits.
    expect(bankPaymentAccountProblem('5000', '50001234567', 'ESSESESS')).toBeNull()
    // A Nordea personkonto and a Swedbank account have ten.
    expect(bankPaymentAccountProblem('3300', '1234567890', 'NDEASESS')).toBeNull()
    expect(bankPaymentAccountProblem('83279', '1234567890', 'NDEASESS')).toBeNull()
    // A clearing number no table lists is not judged.
    expect(bankPaymentAccountProblem('9999', '1234567890', 'NDEASESS')).toBeNull()
  })
})

describe('employeeAccountWarning: what the employee forms say of an account they save', () => {
  it('says the fifth digit is missing before it judges the check digit, whichever bank will pay', () => {
    expect(employeeAccountWarning('8327', '1234567890')).toBe('fifth_digit')
    expect(employeeAccountWarning('83279', '1234567891')).toBe('checksum')
    expect(employeeAccountWarning('83279', '1234567897')).toBeNull()
    expect(employeeAccountWarning('', '')).toBeNull()
  })

  it('says that the account has a digit too many, where the check digit has no opinion', () => {
    expect(employeeAccountWarning('6000', '0123456789')).toBe('too_long')
    expect(employeeAccountWarning('5000', '01234567')).toBe('too_long')
    expect(employeeAccountWarning('5000', '50001234567')).not.toBe('too_long')
  })
})
