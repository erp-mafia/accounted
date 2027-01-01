import { createTranslator } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { PERMANENT_SIGNING_FAILURES } from '@/lib/payments/orders/failed-payment-reason'
import { ordersLetGo } from '../BankIdSigningFlow'
import { asksForVerification, cancelAll, clockLeft, isOpenBankId, madeAgainWith, makeWay, nextStepsAfter, nothingAtBank, OPEN_BANKID_ENDS_MS, payableByHand, previewOfMore, raisesLimitInSwedbank, stepsOffered, waitingText } from '../next-step'
import { cancelUnsentPaymentOrder, type SigningView, type SkattekontoPaymentPreview, type SkattekontoPaymentWarning } from '../payments-client'

describe('the way on from a signing nobody signed', () => {
  it.each([
    ['PSU_RIGHTS_MISSING', ['account', 'signer']],
    ['PSU_OPEN_BANKING_RIGHTS_MISSING', ['signer', 'account']],
    ['PSU_CREDENTIALS_INVALID', ['signer', 'account']],
    // The signer's own BankID: another account changes nothing.
    ['BANKID_NOT_ACTIVATED', ['signer']],
    ['BANKID_EXTENDED_USE_REQUIRED', ['signer']],
    ['PSU_ACCOUNT_LIMIT_EXCEEDED', ['signer', 'again']],
    ['DAILY_PAYMENT_LIMIT_EXCEEDED', ['again', 'account']],
    ['AMOUNT_LIMITATION_CONTROL_FAILED', ['again', 'account']],
    ['FUNDS_NOT_AVAILABLE', ['account', 'again']],
    // Every payment from that account is refused, so signing again is not offered.
    ['DEBTOR_ACCOUNT_INVALID', ['account']],
    ['BANK_AGREEMENT_MISSING', ['account']],
    ['PAYMENT_PRODUCT_AGREEMENT_MISSING', ['account']],
    ['KYC_INVALID', ['account']],
    ['TPP_KYC_INVALID', []],
    ['SCA_REDIRECT_UNSUPPORTED', []],
    ['SIGNING_SESSION_EXPIRED', ['again']],
    ['SCA_FAILED', ['again']],
    ['A_NEW_CODE', ['again']],
    [null, ['again']],
  ])('after %s: %j', (code, steps) => {
    expect(nextStepsAfter(code)).toEqual(steps)
  })

  it('is decided for every refusal that signing again cannot help: the default would offer just that', () => {
    expect([...PERMANENT_SIGNING_FAILURES].filter((code) => nextStepsAfter(code) === nextStepsAfter(null))).toEqual([])
  })
})

describe('what the screen offers of it (stepsOffered)', () => {
  const from = { letGo: 2, nothingAtBank: true, otherAccount: true, signingLink: true }

  it('is all of it when the payments were let go, and the parent and the person can', () => {
    expect(stepsOffered('PSU_RIGHTS_MISSING', from)).toEqual(['account', 'signer'])
    expect(stepsOffered('PSU_ACCOUNT_LIMIT_EXCEEDED', from)).toEqual(['signer', 'again'])
    expect(stepsOffered('PSU_RIGHTS_MISSING', { ...from, otherAccount: false })).toEqual(['signer'])
    expect(stepsOffered('PSU_RIGHTS_MISSING', { ...from, signingLink: false })).toEqual(['account'])
  })

  it('is never another account while the bank keeps the only payment: it may still pay it', () => {
    expect(stepsOffered('PSU_RIGHTS_MISSING', { ...from, letGo: 0, nothingAtBank: false })).toEqual([])
    // The others can go on without the one it keeps.
    expect(stepsOffered('PSU_RIGHTS_MISSING', { ...from, letGo: 1, nothingAtBank: false })).toEqual(['account', 'signer'])
  })

  it('is another account only when every payment has ended unpaid: there is none to sign', () => {
    expect(stepsOffered('PSU_RIGHTS_MISSING', { ...from, letGo: 0 })).toEqual(['account'])
    expect(stepsOffered('SCA_FAILED', { ...from, letGo: 0 })).toEqual([])
  })

  it('is the company\'s verification, as a button of its own, when that is what is missing', () => {
    expect([...PERMANENT_SIGNING_FAILURES].filter(asksForVerification)).toEqual(['TPP_KYC_INVALID'])
    expect(asksForVerification(null)).toBe(false)
  })
})

describe('whether the bank may still pay something of the signing (nothingAtBank)', () => {
  const signing = (...statuses: string[]) => ({ orders: statuses.map((status, i) => ({ id: `o${i}`, status, provider_status: null, outcome_unknown: false })) })

  it.each(['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed'])('it may with one that is %s', (status) => {
    expect(nothingAtBank(signing('approved', status), 1)).toBe(false)
  })

  it('it may not with those let go and those ended unpaid', () => {
    expect(nothingAtBank(signing('approved', 'rejected', 'cancelled', 'failed'), 1)).toBe(true)
    expect(nothingAtBank(signing('rejected'), 0)).toBe(true)
    expect(nothingAtBank(signing(), 2)).toBe(true)
    expect(nothingAtBank(null, 1)).toBe(true)
  })

  it('it may when the answer names none and let none go: they may be in another signing by now', () => {
    expect(nothingAtBank(signing(), 0)).toBe(false)
    expect(nothingAtBank(null, 0)).toBe(false)
  })
})

describe('whether the payment can be made by hand in the bank instead (payableByHand)', () => {
  it('never while the bank may still pay it', () => {
    expect([true, false].map((none) => payableByHand('PSU_RIGHTS_MISSING', none))).toEqual([true, false])
    expect([true, false].map((none) => payableByHand(null, none))).toEqual([true, false])
  })

  it('never one the bank says it has already: it would be paid twice', () => {
    expect(payableByHand('PAYMENT_DUPLICATES_EXISTS', true)).toBe(false)
  })
})

describe('what is said of the payments that wait (waitingText)', () => {
  const from = { letGo: 2, waits: 0, kept: 0, steps: [], linkSent: false, onLink: false }

  it('names what to do about an account the bank refuses, where no button does it', () => {
    expect(waitingText('DEBTOR_ACCOUNT_INVALID', from)).toEqual({ key: 'signing_waits_account', count: 2 })
    // The one who signs on a link has no Betalningar to cancel in.
    expect(waitingText('DEBTOR_ACCOUNT_INVALID', { ...from, onLink: true })).toEqual({ key: 'signing_waits_account_link', count: 2 })
    expect(waitingText('DEBTOR_ACCOUNT_INVALID', { ...from, steps: ['account'] })).toBeNull()
    expect(waitingText('DEBTOR_ACCOUNT_INVALID', { ...from, letGo: 0 })).toBeNull()
  })

  it('leaves the place to what is said of those the bank keeps, except on the link, where nothing is said of them', () => {
    expect(waitingText('DEBTOR_ACCOUNT_INVALID', { ...from, letGo: 1, kept: 1 })).toBeNull()
    expect(waitingText('DEBTOR_ACCOUNT_INVALID', { ...from, letGo: 1, kept: 1, onLink: true })).toEqual({ key: 'signing_waits_account_link', count: 1 })
  })

  it('says that they are signed once it is sorted out, on Betalningar or on the link', () => {
    expect(waitingText('PSU_RIGHTS_MISSING', { ...from, waits: 3 })).toEqual({ key: 'signing_waits', count: 3 })
    expect(waitingText('PSU_RIGHTS_MISSING', { ...from, waits: 3, onLink: true })).toEqual({ key: 'signing_waits_link', count: 3 })
    expect(waitingText('SCA_FAILED', from)).toBeNull()
  })

  it('says that they wait for the person the link went to, whatever the reason', () => {
    for (const code of ['DEBTOR_ACCOUNT_INVALID', 'PSU_RIGHTS_MISSING']) expect(waitingText(code, { ...from, waits: 2, linkSent: true })).toEqual({ key: 'signing_link_out', count: 2 })
  })
})

describe('the payments out of the way before the same is paid another way', () => {
  const answering = (...answers: number[]) => {
    const asked: Array<[string, unknown]> = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      asked.push([url, JSON.parse(String(init.body))])
      return new Response(JSON.stringify({ data: { cancelled: true, status: 'cancelled', amount: asked.length * 1000 } }), { status: answers.shift() ?? 200 })
    })
    return asked
  }
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('cancels each only while the bank does not have it, and says what each was to pay', async () => {
    const asked = answering()
    expect(await cancelAll(['o1', 'o2'])).toEqual([1000, 2000])
    expect(asked).toEqual(['o1', 'o2'].map((id) => [`/api/payments/orders/${id}/cancel`, { only_unsent: true }]))
  })

  it('cancels one made here only while it is to pay just what was made', async () => {
    const asked = answering()
    await cancelUnsentPaymentOrder('o1', 11_000)
    expect(asked).toEqual([['/api/payments/orders/o1/cancel', { only_unsent: { amount: 11_000 } }]])
  })

  it('makes them drafts again, which the new ones replace', async () => {
    const asked = answering()
    await makeWay(['o1', 'o2'])
    expect(asked).toEqual([['/api/payments/orders/unapprove', { order_ids: ['o1', 'o2'] }]])
  })

  it('asks for nothing when none is left', async () => {
    const asked = answering()
    expect(await cancelAll([])).toEqual([])
    await makeWay([])
    expect(asked).toEqual([])
  })

  it('stops at the first that is not cancelled, so nothing is paid twice', async () => {
    const asked = answering(200, 409, 200)
    await expect(cancelAll(['o1', 'o2', 'o3'])).rejects.toThrow()
    expect(asked.map(([url]) => url)).toEqual(['/api/payments/orders/o1/cancel', '/api/payments/orders/o2/cancel'])
  })
})

describe('what a payment to the tax account is made again with (madeAgainWith)', () => {
  const order = { amount: 16000, requested_execution_date: '2027-01-11' }

  it('is its own day, and what the screen asked for as it was asked: paid meanwhile, the server then finds nothing due', () => {
    expect(madeAgainWith(order, 16000, 16000)).toEqual({ day: '2027-01-11', amount: null })
  })

  it('is all that was in it, when another payment of the day was in it or was added to it since', () => {
    expect(madeAgainWith(order, 16000, 11000)).toEqual({ day: '2027-01-11', amount: 16000 })
    expect(madeAgainWith(order, 21000, 16000)).toEqual({ day: '2027-01-11', amount: 21000 })
  })

  it('is what it was made for, when the bank refused it and none was left to cancel', () => {
    expect(madeAgainWith(order, undefined, 11000)).toEqual({ day: '2027-01-11', amount: 16000 })
    expect(madeAgainWith(order, undefined, 16000)).toEqual({ day: '2027-01-11', amount: null })
  })
})

describe('a payment to the tax account that is more than the screen said (previewOfMore)', () => {
  const shown = { amount: 11000.1, requested_execution_date: '2027-01-11', warnings: [{ code: 'late' }] } as SkattekontoPaymentPreview
  const made = (amount: number) => ({ id: 'o1', status: 'draft', amount }) as Parameters<typeof previewOfMore>[1]
  const silent = { warnings: [] }
  const paid = (amount: number) => ({ amount, signs: [{ code: 'same_ocr_bank_row' as const, date: '2027-01-04' }] })
  const same = (id: string): SkattekontoPaymentWarning => ({ code: 'possible_duplicate', payment_order_id: id, status: 'draft' })

  it('is shown as it is now: somebody made one for the day meanwhile, and this one was added to it', () => {
    expect(previewOfMore(shown, made(22000.3), silent)).toEqual({ ...shown, looks_paid: [], merges_into: { payment_order_id: 'o1', status: 'draft', amount: 11000.2, total: 22000.3 } })
    const said = { ...shown, merges_into: { payment_order_id: 'o1', status: 'draft', amount: 4000, total: 15000.1 } }
    expect(previewOfMore(said, made(20000.1), silent)?.merges_into).toMatchObject({ amount: 9000, total: 20000.1 })
  })

  it('says of that payment what the server says: of the same amount, or paid already by its bank row', () => {
    const more = previewOfMore({ ...shown, looks_paid: [paid(11000.1)] }, made(22000.3), { warnings: [same('o1')], looks_paid: [paid(11000.1), paid(11000.2)] })
    expect(more?.warnings).toEqual([{ code: 'late' }, same('o1')])
    expect(more?.looks_paid).toEqual([paid(11000.1), paid(11000.2)])
    // Each is named once, also what the screen named before the payment was more.
    expect(previewOfMore({ ...shown, warnings: [same('o1')] }, made(22000.3), { warnings: [same('o1')] })?.warnings).toEqual([same('o1')])
    expect(previewOfMore({ ...shown, looks_paid: [paid(11000.1)] }, made(22000.2), { warnings: [], looks_paid: [paid(11000.1)] })?.looks_paid).toEqual([paid(11000.1)])
  })

  it('takes nothing else from that answer: a debt asked for anew, as an amount typed in, looks paid by a row taken off it already', () => {
    const more = previewOfMore(shown, made(15000.1), { warnings: [same('another'), { code: 'not_filed' }], looks_paid: [paid(11000.1)] })
    expect(more).toMatchObject({ warnings: [{ code: 'late' }], looks_paid: [] })
    // And nothing the screen said goes.
    expect(previewOfMore({ ...shown, warnings: [same('another')], looks_paid: [paid(40000)] }, made(15000.1), silent)).toMatchObject({ warnings: [same('another')], looks_paid: [paid(40000)] })
  })

  it('needs no second look when the screen said it already, or said more', () => {
    expect(previewOfMore(shown, made(11000.1), silent)).toBeNull()
    const said = { ...shown, merges_into: { payment_order_id: 'o1', status: 'draft', amount: 4000, total: 15000.1 } }
    expect(previewOfMore(said, made(15000.1), silent)).toBeNull()
    // The other payment was cancelled meanwhile: what is left is what the person asked for.
    expect(previewOfMore(said, made(11000.1), silent)).toBeNull()
  })
})

describe('the payments a signing let go (ordersLetGo)', () => {
  const orders = ['o1', 'o2', 'o3'].map((id) => ({ id }))
  const ids = (view: Partial<SigningView> | null, code: string | null = null) =>
    ordersLetGo(view && { status: 'failed', orders: [], ...view }, orders, code).map((o) => o.id)
  const at = (id: string, status: string) => ({ id, status, provider_status: null, outcome_unknown: false })

  it('are those the server names', () => {
    expect(ids({ sign_anew: ['o1', 'o3'], refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }] })).toEqual(['o1', 'o3'])
    // No more than those: another left the signing and is changed, or in a new one, by now.
    expect(ids({ sign_anew: ['o1'] })).toEqual(['o1'])
  })

  it('are all of them when the refusal says that no signing holds any', () => {
    expect(ids(null, 'PSU_RIGHTS_MISSING')).toEqual(['o1', 'o2', 'o3'])
    expect(ids({}, 'PSU_RIGHTS_MISSING')).toEqual(['o1', 'o2', 'o3'])
    expect(ids({}, 'DEBTOR_ACCOUNT_INVALID')).toEqual(['o1', 'o2', 'o3'])
  })

  it('leave out one the bank refused, keeps, took, or that was cancelled with the signing', () => {
    expect(ids({ refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }] })).toEqual(['o1', 'o3'])
    expect(ids({ orders: [at('o2', 'submitted')] }, 'PSU_RIGHTS_MISSING')).toEqual(['o1', 'o3'])
    expect(ids({ orders: [at('o1', 'accepted'), at('o2', 'failed')], refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }] })).toEqual(['o3'])
    // Told one by one: which was cancelled, and which wait to be signed.
    expect(ids({ orders: [at('o1', 'cancelled'), at('o2', 'approved'), at('o3', 'approved')] }, 'PSU_RIGHTS_MISSING')).toEqual(['o2', 'o3'])
  })

  it('are none when the answer only says that the signing is over: they may be in another by now', () => {
    expect(ids({}, 'SIGNING_SESSION_EXPIRED')).toEqual([])
    expect(ids({ status: 'cancelled' })).toEqual([])
  })
})

describe('where the day\'s limit is raised', () => {
  it.each(['Swedbank', 'Sparbanken Tanum', 'Falkenbergs Sparbank'])('at %s, in the online bank they share', (bank) => {
    expect(raisesLimitInSwedbank('DAILY_PAYMENT_LIMIT_EXCEEDED', bank)).toBe(true)
    expect(raisesLimitInSwedbank('AMOUNT_LIMITATION_CONTROL_FAILED', bank)).toBe(true)
    // The signer's own limit is somebody else's to raise.
    expect(raisesLimitInSwedbank('PSU_ACCOUNT_LIMIT_EXCEEDED', bank)).toBe(false)
  })

  it.each(['Sparbanken Syd', 'SEB', 'Handelsbanken', null])('is not told for %s', (bank) => {
    expect(raisesLimitInSwedbank('DAILY_PAYMENT_LIMIT_EXCEEDED', bank)).toBe(false)
  })
})

describe('a BankID the bank has open already', () => {
  it('is waited out, in minutes and seconds', () => {
    expect(['AUTHENTICATION_SESSION_ONGOING', 'SIGNING_SESSION_ONGOING'].map(isOpenBankId)).toEqual([true, true])
    expect(['SIGNING_SESSION_EXPIRED', null, undefined].map(isOpenBankId)).toEqual([false, false, false])
    expect([OPEN_BANKID_ENDS_MS, 125_000, 59_001, 9_000, 0, -5].map(clockLeft)).toEqual(['3:00', '2:05', '1:00', '0:09', '0:00', '0:00'])
  })
})

describe.each([
  { locale: 'sv', messages: sv },
  { locale: 'en', messages: en },
] as const)('in words ($locale)', ({ locale, messages }) => {
  const t = createTranslator({ locale, messages: { bank_payments: messages.bank_payments }, namespace: 'bank_payments' })

  it('says to cancel a payment from an account the bank refuses, by the names on screen', () => {
    for (const count of [1, 2]) {
      const text = t('signing_waits_account', { count })
      for (const name of [messages.payments_page.title, messages.payments_page.section_to_sign, messages.payments_page.cancel_one]) expect(text).toContain(name)
    }
  })

  it('says it to the one on a signing link too, of the payments that are not signed: the bank may keep others', () => {
    const texts = [1, 2].map((count) => t('signing_waits_account_link', { count }))
    expect(new Set(texts).size).toBe(2)
    for (const text of texts) expect(text).toMatch(locale === 'sv' ? /avbryta betalning.* som inte är signerad.* och betala från ett annat konto/ : /cancel the payment.* not signed and pay from another account/)
  })

  it('tells one other payment from several', () => {
    expect(t('sign_others', { count: 1 })).not.toBe(t('sign_others', { count: 2 }))
  })
})
