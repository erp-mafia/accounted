/**
 * The submit hook, walked through what a person does, one handler at a time:
 * which requests leave the editor when a registration is confirmed.
 *
 * The hook keeps its state in a few of React's hooks, so a slot store stands
 * in for React: render() runs the hook the way a render does, the handlers it
 * hands out write the slots, and the next render() sees them. No DOM and no
 * renderer. fetch is the only way out, and it is recorded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import type { PayerChoice } from '@/lib/expenses/payer'
import type { SupplierInvoiceFormData } from '@/lib/supplier-invoices/form-payload'
import { visibleText } from '@/tests/i18n-render'
import { TOAST_DEFAULT_MS, TOAST_MAX_MS } from '@/components/ui/toast-duration'

const store = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, written: false }))
/** Said when the place for a red line is gone (lost-failure.ts). */
const lostToast = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({ toast: lostToast }))
/** The language the person uses the app in. */
const reads = vi.hoisted(() => ({ locale: 'sv' }))
vi.mock('next-intl', async (importOriginal) => ({ ...(await importOriginal<typeof import('next-intl')>()), useLocale: () => reads.locale }))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  /** The slot of the hook call at this position in the render, created on the first render. */
  const slot = (initial: () => unknown): number => {
    const index = store.cursor++
    if (!(index in store.slots)) store.slots[index] = initial()
    return index
  }
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = slot(() => (typeof initial === 'function' ? (initial as () => unknown)() : initial))
      const set = (next: unknown) => {
        store.slots[index] = typeof next === 'function' ? (next as (previous: unknown) => unknown)(store.slots[index]) : next
        store.written = true
      }
      return [store.slots[index], set]
    },
    useRef: (initial: unknown) => store.slots[slot(() => ({ current: initial }))],
    useCallback: (handler: unknown) => handler,
    // Run once; its slot holds the cleanup, which leave() runs.
    useEffect: (effect: () => unknown) => void slot(effect),
    useReducer: (reducer: (state: unknown, action: unknown) => unknown, initial: unknown) => {
      const index = slot(() => initial)
      const dispatch = (action: unknown) => {
        store.slots[index] = reducer(store.slots[index], action)
      }
      return [store.slots[index], dispatch]
    },
  }
})

// Under a plain name: it runs on the slot store above, not inside a React render.
import { useSupplierInvoiceSubmit as supplierInvoiceSubmit } from '../use-supplier-invoice-submit'

type HookParams = Parameters<typeof supplierInvoiceSubmit>[0]

const fetchMock = vi.fn()
const finishCreate = vi.fn()

/** One render of the hook: the state as it is now, and handlers that see it. */
function render(overrides: Partial<HookParams> = {}): ReturnType<typeof supplierInvoiceSubmit> {
  store.cursor = 0
  store.written = false
  const hook = supplierInvoiceSubmit({
    t: ((key: string) => key) as never,
    ta: ((key: string) => key) as never,
    toast: vi.fn() as never,
    isEF: false,
    inboxItemId: null,
    originalExtracted: null,
    buildPayload: (data) => data,
    reset: vi.fn(),
    finishCreate,
    documentUploadInProgress: false,
    documentUploadFailed: false,
    showNoPeriodWarning: false,
    canUseAccrual: false,
    invoiceNumberInputRef: { current: null },
    euSupplier: false,
    // The payment reference is on one other invoice of the supplier: every
    // registration passes the review dialog, an enskild firma's too.
    acknowledgesInReview: async () => true,
    ...overrides,
  })
  // State written while it renders renders it again, as React does.
  return store.written ? render(overrides) : hook
}

/** The person leaves the form. */
const leave = () => store.slots.forEach((held) => typeof held === 'function' && held())

const form = (payer: PayerChoice): SupplierInvoiceFormData => ({
  supplier_id: 'supplier-1',
  supplier_invoice_number: 'F-2002',
  invoice_date: '2026-10-01',
  due_date: '2026-10-31',
  delivery_date: '',
  currency: 'SEK',
  exchange_rate: '',
  reverse_charge: false,
  reverse_charge_kind: '',
  payment_reference: '5550001',
  notes: '',
  payer,
  claimant_name: '',
  employee_id: '',
  items: [{ description: 'Lokalhyra', amount: 1000, account_number: '5010', vat_rate: 0.25 }],
})

/** Every request the editor sent, in order: "POST /api/...". */
const requests = (): string[] => fetchMock.mock.calls.map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`)

const CREATE = 'POST /api/supplier-invoices'
const APPROVE = 'POST /api/supplier-invoices/si-1/approve'
const matchTo = (transactionId: string) => `POST /api/transactions/${transactionId}/match-supplier-invoice`

beforeEach(() => {
  vi.clearAllMocks()
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  reads.locale = 'sv'
  store.slots.length = 0
  fetchMock.mockImplementation(async (url: string) => {
    const body = /register-and-settle$/.test(url)
      ? { data: { supplier_invoice_id: 'si-1', arrival_number: 7, settled: true, settlement_error: null } }
      : { data: { id: 'si-1', arrival_number: 7 } }
    return { ok: true, status: 200, json: async () => body }
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useSupplierInvoiceSubmit: under a VAT registration in another country', () => {
  const abroad: SupplierInvoiceFormData = {
    ...form('unpaid'),
    vat_registration_id: 'reg-nl',
    registration_purchase: 'local_vat',
    items: [{ description: 'Varor', amount: 1000, account_number: '4010', vat_rate: 0.21 }],
  }

  it('takes that country\'s rate, which the Swedish return has none of', async () => {
    await render().onSubmit(abroad)
    expect(render().showReview).toBe(true)

    store.slots.length = 0
    await render().onSubmit({ ...abroad, vat_registration_id: '', registration_purchase: '' })
    expect(render().showReview).toBe(false)
  })

  it('stops at the registration that would refuse the invoice, and sends nothing', async () => {
    const onMissingField = vi.fn()
    await render({ registrationRefused: true, onMissingField }).onSubmit(abroad)
    expect(onMissingField).toHaveBeenCalledWith('vat_registration')
    expect(render().showReview).toBe(false)
    expect(requests()).toEqual([])
  })
})

describe('useSupplierInvoiceSubmit: a registration while the rate of a new invoice date is on its way', () => {
  // The field still holds the rate of the date before when the person saves.
  const invoice = (payer: PayerChoice): SupplierInvoiceFormData => ({ ...form(payer), currency: 'EUR', exchange_rate: '11.1' })
  const sent = () => JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as SupplierInvoiceFormData

  it('waits for it, busy, and registers at it', async () => {
    let answer = (_rate: string) => {}
    const rateFor = vi.fn(() => new Promise<string>((resolve) => { answer = resolve }))
    const hook = () => render({ isEF: true, acknowledgesInReview: async () => false, rateFor })
    const saved = hook().onSubmit(invoice('unpaid'))

    expect(rateFor).toHaveBeenCalledWith(invoice('unpaid'))
    expect(hook().isSubmitting).toBe(true)
    expect(requests()).toEqual([])

    answer('11.2')
    await saved
    await vi.waitFor(() => expect(requests()).toEqual([CREATE, APPROVE]))
    expect(sent().exchange_rate).toBe('11.2')
  })

  it('registers nothing once the form is left while it waits', async () => {
    let answer = (_rate: string) => {}
    const hook = () => render({
      isEF: true,
      acknowledgesInReview: async () => false,
      rateFor: () => new Promise<string>((resolve) => { answer = resolve }),
    })
    const saved = hook().onSubmit(invoice('unpaid'))

    leave()
    answer('11.2')
    await saved
    expect(requests()).toEqual([])
  })

  it('shows it in the review, and registers at it', async () => {
    const hook = () => render({ rateFor: async () => '11.2' })
    await hook().onSubmit(invoice('unpaid'))
    expect(hook()).toMatchObject({ showReview: true, isSubmitting: false, pendingData: { exchange_rate: '11.2' } })

    await hook().handleConfirm()
    expect(sent().exchange_rate).toBe('11.2')
  })

  it('has it when the bank row is picked', async () => {
    const hook = () => render({ rateFor: async () => '11.2' })
    await hook().onSubmit(invoice('company'))
    expect(hook()).toMatchObject({ showBankPicker: true, isSubmitting: false })

    await hook().handlePickTransaction('tx-X')
    await hook().handleConfirm()
    expect(sent().exchange_rate).toBe('11.2')
  })
})

describe('useSupplierInvoiceSubmit: a bank row belongs to the submit it was picked for', () => {
  const companies: Array<[string, boolean, string[]]> = [
    // An enskild firma's registration is attested at once; an aktiebolag's is not.
    ['an enskild firma', true, [CREATE, APPROVE]],
    ['an aktiebolag', false, [CREATE]],
  ]

  it.each(companies)(
    '%s: Obetald after a pick the person stepped back from is registered unpaid, matched to no bank row',
    async (_name, isEF, registersUnpaid) => {
      const hook = () => render({ isEF })
      // Vem betalade: Företaget. The picker opens, and row X is picked.
      await hook().onSubmit(form('company'))
      expect(hook().showBankPicker).toBe(true)
      await hook().handlePickTransaction('tx-X')
      expect(hook().showReview).toBe(true)
      // Tillbaka. Vem betalade: Ingen ännu. Registrera: the review opens again.
      hook().setShowReview(false)
      await hook().onSubmit(form('unpaid'))
      expect(hook().showReview).toBe(true)
      expect(requests()).toEqual([])
      // "Registrera ändå".
      await hook().handleConfirm()

      expect(requests()).toEqual(registersUnpaid)
      expect(requests()).not.toContain(matchTo('tx-X'))
      expect(finishCreate).toHaveBeenCalledTimes(1)
    },
  )

  it.each(companies)('%s: the row picked for a submit is matched when that submit is confirmed', async (_name, isEF, registersUnpaid) => {
    const hook = () => render({ isEF })
    await hook().onSubmit(form('company'))
    await hook().handlePickTransaction('tx-X')
    await hook().handleConfirm()

    expect(requests()).toEqual([...registersUnpaid, matchTo('tx-X')])
  })

  it('a second pick replaces the first: the registration is matched to the row picked for it', async () => {
    const hook = () => render({ isEF: true })
    await hook().onSubmit(form('company'))
    await hook().handlePickTransaction('tx-X')
    hook().setShowReview(false)
    await hook().onSubmit(form('company'))
    await hook().handlePickTransaction('tx-Y')
    await hook().handleConfirm()

    expect(requests()).toEqual([CREATE, APPROVE, matchTo('tx-Y')])
  })

  describe('with the bank row the Inkorg already knows', () => {
    const inbox = { isEF: true, inboxItemId: 'item-1', settleTransactionId: 'tx-S' }
    const CONVERT = 'POST /api/extensions/ext/invoice-inbox/items/item-1/convert'

    it('registers and settles against it when the company paid', async () => {
      const hook = () => render(inbox)
      await hook().onSubmit(form('company'))
      expect(hook().showReview).toBe(true)
      await hook().handleConfirm()

      expect(requests()).toEqual(['POST /api/inkorg/items/item-1/register-and-settle'])
    })

    it('leaves it alone once the person says nobody has paid yet', async () => {
      const hook = () => render(inbox)
      await hook().onSubmit(form('company'))
      hook().setShowReview(false)
      await hook().onSubmit(form('unpaid'))
      await hook().handleConfirm()

      expect(requests()).toEqual([CONVERT, APPROVE])
      expect(requests()).not.toContain(matchTo('tx-S'))
    })
  })
})

/**
 * The review dialog stays open while the registration runs. A request without
 * an answer used to leave it running for good, with no reason given. The
 * server may have registered the invoice all the same, and a självfaktura has
 * no number that would stop a second one: the person is told to look first.
 */
describe('useSupplierInvoiceSubmit: a registration without an answer ends, and says so', () => {
  const noJson = async () => {
    throw new SyntaxError('Unexpected token <')
  }
  /** The ways an answer is lost: no connection, the platform's own page after too long, a body cut off. */
  const LOST: Array<[string, () => Promise<unknown>]> = [
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 504 page', async () => ({ ok: false, status: 504, json: noJson })],
    ['a 200 that cannot be read', async () => ({ ok: true, status: 200, json: noJson })],
  ]
  const existing = { id: 'si-0', supplier_invoice_number: 'F-2002', status: 'credited', credit_note_id: 'cn-0' }
  const taken = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: { code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER', message: 'Numret finns redan', details: { existing } } }),
  })
  const lostOn = (path: RegExp, answer = LOST[0][1]) => {
    const answers = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: string) => (path.test(url) ? answer() : answers(url)))
  }

  it.each(LOST)('%s: in the review, which stays open', async (_name, answer) => {
    lostOn(/\/api\/supplier-invoices$/, answer)
    const hook = () => render()
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()

    expect(hook()).toMatchObject({ isSubmitting: false, showReview: true, reviewFailure: 'register_no_answer' })
    expect(finishCreate).not.toHaveBeenCalled()
  })

  it.each(LOST)('%s: in the form, for an enskild firma', async (_name, answer) => {
    lostOn(/\/api\/supplier-invoices$/, answer)
    const hook = () => render({ isEF: true })
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()

    expect(hook()).toMatchObject({ isSubmitting: false, submitFailure: 'register_no_answer' })
    expect(finishCreate).not.toHaveBeenCalled()
  })

  it('a refusal without JSON is a refusal', async () => {
    lostOn(/\/api\/supplier-invoices$/, async () => ({ ok: false, status: 413, json: noJson }))
    const hook = () => render()
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()

    expect(hook().reviewFailure).toMatch(/^register_invoice_failed_title: /)
  })

  it.each([
    ['sv', 'Leverantörsfakturan kunde inte skapas.'],
    ['en', 'Failed to create supplier invoice.'],
  ])('a refusal is read in the language of the person: %s', async (locale, sentence) => {
    reads.locale = locale
    const error = { code: 'SI_CREATE_FAILED', message: 'Leverantörsfakturan kunde inte skapas.', message_en: 'Failed to create supplier invoice.' }
    lostOn(/\/api\/supplier-invoices$/, async () => ({ ok: false, status: 500, json: async () => ({ error }) }))
    const hook = () => render()
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()

    expect(hook().reviewFailure).toBe(`register_invoice_failed_title: ${sentence}`)
  })

  it('in the form, when it was to settle against a bank row', async () => {
    lostOn(/register-and-settle$/)
    const hook = () => render({ isEF: true, inboxItemId: 'item-1', settleTransactionId: 'tx-S' })
    await hook().onSubmit(form('company'))
    await hook().handleConfirm()

    expect(hook()).toMatchObject({ isSubmitting: false, showReview: false, submitFailure: 'register_no_answer' })
    expect(finishCreate).not.toHaveBeenCalled()
  })

  it('in the form, when it was to be matched to a picked bank row', async () => {
    lostOn(/\/api\/supplier-invoices$/)
    const hook = () => render({ isEF: true })
    await hook().onSubmit(form('company'))
    await hook().handlePickTransaction('tx-X')
    await hook().handleConfirm()

    expect(hook()).toMatchObject({ isSubmitting: false, submitFailure: 'register_no_answer' })
    expect(requests()).toEqual([CREATE])
  })

  it('after the credit note in its way was undone', async () => {
    lostOn(/\/api\/supplier-invoices$/, taken)
    const toast = vi.fn()
    const t = ((key: string, values?: { reason?: string }) => values?.reason ?? key) as never
    const hook = () => render({ toast: toast as never, t })
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()
    expect(hook().conflict).toMatchObject({ existing })
    lostOn(/\/api\/supplier-invoices$/)
    await hook().handleUncreditAndRetry()

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'uncredit_but_register_failed_title', description: 'register_no_answer' }))
  })

  // Nothing holds the form while an enskild firma's registration runs, and the number dialog goes with it.
  it.each([
    ['a lost answer', LOST[0][1], 'register_no_answer'],
    ['a number that is taken', taken, expect.stringMatching(/^register_invoice_failed_title: ./)],
  ])('%s is said in a toast when the form was left before it came', async (_what, answer, title) => {
    vi.stubGlobal('document', { querySelectorAll: () => [] })
    lostOn(/\/api\/supplier-invoices$/, () => {
      leave()
      return answer()
    })
    const hook = () => render({ isEF: true })
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()
    vi.advanceTimersByTime(2000)

    expect(lostToast).toHaveBeenCalledWith({ title, variant: 'destructive' })
  })

  it('is gone when the review opens again, which may be about another invoice', async () => {
    lostOn(/\/api\/supplier-invoices$/)
    const hook = () => render()
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()
    hook().setShowReview(false)
    await hook().onSubmit(form('unpaid'))

    expect(hook()).toMatchObject({ showReview: true, reviewFailure: null })
  })

  it('why a credit note could not be undone is gone when the number dialog opens again', async () => {
    lostOn(/\/api\/supplier-invoices$/, taken)
    lostOn(/uncredit$/, async () => ({ ok: false, status: 409, json: async () => ({}) }))
    const hook = () => render()
    const register = async () => {
      await hook().onSubmit(form('unpaid'))
      await hook().handleConfirm()
    }
    await register()
    await hook().handleUncreditAndRetry()
    expect(hook().conflictFailure).toMatch(/^uncredit_failed_title: ./)
    hook().setConflict(null)
    await register()

    expect(hook()).toMatchObject({ conflict: { existing }, conflictFailure: null })
  })

  it.each([['an enskild firma', true], ['an aktiebolag', false]])(
    '%s: registered but not matched is said, and the editor goes on to the invoice',
    async (_name, isEF) => {
      lostOn(/match-supplier-invoice$/)
      const toast = vi.fn()
      const hook = () => render({ isEF, toast: toast as never })
      await hook().onSubmit(form('company'))
      await hook().handlePickTransaction('tx-X')
      await hook().handleConfirm()

      expect(hook().isSubmitting).toBe(false)
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'invoice_registered_match_failed_title', variant: 'destructive' }))
      expect(finishCreate).toHaveBeenCalledWith('si-1')
    },
  )
})

/**
 * The toaster shows one toast at a time (use-toast TOAST_LIMIT), and the
 * registration's own is the last: what the server warned about is said in
 * that one, or nobody reads it.
 */
describe('useSupplierInvoiceSubmit: what the server warned about is on screen once the invoice is registered', () => {
  const WARNINGS = [
    { code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Periodiseringen kunde inte skapas.', message_en: 'The accrual schedule could not be created.' },
    { code: 'SUPPLIER_PAYEE_CHANGED', message: 'Betalningen är spärrad.', message_en: 'The payment is held.' },
    { code: 'NOT_KNOWN_TO_THE_FORM', message: 'Se över raden.', message_en: 'Look at the row again.' },
  ]
  const FAILED = async () => ({ ok: false, status: 409, json: async () => ({ error: { code: 'X', message: 'Gick inte' } }) })

  /** The register doors answer their warnings; `others` answers another path another way. */
  function warned(warnings: unknown[] = WARNINGS, others: (url: string) => Promise<unknown> | null = () => null) {
    const answers = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: string) => {
      const other = others(url)
      if (other) return other
      const answer = await answers(url)
      if (!/(supplier-invoices|\/convert|register-and-settle)$/.test(url)) return answer
      const body = await answer.json()
      return { ...answer, json: async () => ({ ...body, warnings }) }
    })
  }

  /** What is left on screen after every toast the hook asked for, by the toaster's own reducer. */
  async function onScreen(toast: ReturnType<typeof vi.fn>) {
    const { reducer } = await vi.importActual<typeof import('@/components/ui/use-toast')>('@/components/ui/use-toast')
    const shown = toast.mock.calls.reduce(
      (state, [asked], index) => reducer(state, { type: 'ADD_TOAST', toast: { ...asked, id: String(index) } }),
      { toasts: [] } as Parameters<typeof reducer>[0],
    ).toasts
    expect(shown).toHaveLength(1)
    return { ...shown[0]!, text: visibleText(renderToString(createElement('div', null, shown[0]!.title, ' ', shown[0]!.description))) }
  }

  const inbox = { inboxItemId: 'item-1', settleTransactionId: 'tx-S' }
  const PATHS: Array<[string, Partial<HookParams>, PayerChoice, string | null, string]> = [
    ['an aktiebolag, nobody has paid yet', {}, 'unpaid', null, 'invoice_registered_title'],
    ['an enskild firma, nobody has paid yet', { isEF: true }, 'unpaid', null, 'invoice_registered_title'],
    ['a person paid', {}, 'owner', null, 'expense_registered_title'],
    ['an aktiebolag, a picked bank row', {}, 'company', 'tx-X', 'invoice_registered_and_matched_title'],
    ['an enskild firma, a picked bank row', { isEF: true }, 'company', 'tx-X', 'invoice_registered_and_matched_title'],
    ['the bank row the Inkorg knows', inbox, 'company', null, 'invoice_registered_and_matched_title'],
    ['an invoice from the Inkorg nobody has paid yet', inbox, 'unpaid', null, 'invoice_registered_title'],
  ]

  async function register(params: Partial<HookParams>, payer: PayerChoice, picked: string | null) {
    const toast = vi.fn()
    const hook = () => render({ ...params, toast: toast as never })
    await hook().onSubmit(form(payer))
    if (picked) await hook().handlePickTransaction(picked)
    await hook().handleConfirm()
    return onScreen(toast)
  }

  it.each(PATHS)('%s: every warning, in the reader\'s language', async (_name, params, payer, picked, title) => {
    warned()
    const sv = await register(params, payer, picked)
    expect(sv.title).toBe(title)
    expect(sv.text).toEqual(expect.arrayContaining(WARNINGS.map((warning) => warning.message)))

    store.slots.length = 0
    reads.locale = 'en'
    const en = await register(params, payer, picked)
    expect(en.text).toEqual(expect.arrayContaining(WARNINGS.map((warning) => warning.message_en)))
  })

  it.each<[string, Partial<HookParams>, PayerChoice, string | null, RegExp, string]>([
    ['the match', {}, 'company', 'tx-X', /match-supplier-invoice$/, 'invoice_registered_match_failed_title'],
    ['an enskild firma\'s attest', { isEF: true }, 'unpaid', null, /approve$/, 'warning_title'],
  ])('beside what else went wrong: %s', async (_name, params, payer, picked, path, title) => {
    warned(WARNINGS, (url) => (path.test(url) ? FAILED() : null))
    const shown = await register(params, payer, picked)

    expect(shown).toMatchObject({ title, variant: 'destructive' })
    expect(shown.text).toEqual(expect.arrayContaining(WARNINGS.map((warning) => warning.message)))
  })

  it.each([
    ['failed too', /(approve|match-supplier-invoice)$/, true],
    ['went through', /match-supplier-invoice$/, false],
  ])('an enskild firma whose match failed is told whether the attest %s', async (_name, path, says) => {
    warned(WARNINGS, (url) => (path.test(url) ? FAILED() : null))
    const shown = await register({ isEF: true }, 'company', 'tx-X')
    expect(shown.title).toBe('invoice_registered_match_failed_title')
    expect(shown.text.join(' ').includes('auto_approve_failed_description')).toBe(says)
  })

  it.each([['an aktiebolag', false], ['an enskild firma', true]])(
    '%s that books at the match: what the match warned about',
    async (_name, isEF) => {
      const warning = { code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Matchningens periodisering saknas.' }
      warned([WARNINGS[2]!], (url) =>
        /match-supplier-invoice$/.test(url) ? Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, warnings: [warning] }) }) : null,
      )
      const shown = await register({ isEF }, 'company', 'tx-X')
      expect(shown).toMatchObject({ title: 'invoice_registered_and_matched_title', variant: 'destructive' })
      expect(shown.text).toEqual(expect.arrayContaining([WARNINGS[2]!.message, warning.message]))
    },
  )

  it.each([['an aktiebolag', false], ['an enskild firma', true]])('%s whose match failed after it booked the registration: what that warned about', async (_name, isEF) => {
    const warning = { code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Matchningens periodisering saknas.' }
    warned([WARNINGS[2]!], (url) =>
      /match-supplier-invoice$/.test(url)
        ? Promise.resolve({ ok: false, status: 500, json: async () => ({ error: { code: 'X', message: 'Gick inte' }, warnings: [warning] }) })
        : null,
    )
    const shown = await register({ isEF }, 'company', 'tx-X')
    expect(shown.title).toBe('invoice_registered_match_failed_title')
    expect(shown.text).toEqual(expect.arrayContaining([WARNINGS[2]!.message, warning.message]))
  })

  it('after a credit was undone: what the undoing and the registration warned about', async () => {
    const existing = { id: 'si-0', supplier_invoice_number: 'F-2002', status: 'credited', credit_note_id: 'cn-0' }
    let taken = true
    warned(WARNINGS, (url) => {
      if (/uncredit$/.test(url)) {
        taken = false
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ data: {}, warnings: [{ code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Originalets periodisering startade inte om.' }] }) })
      }
      return taken && /supplier-invoices$/.test(url)
        ? Promise.resolve({ ok: false, status: 409, json: async () => ({ error: { code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER', message: 'x', details: { existing } } }) })
        : null
    })
    const toast = vi.fn()
    const hook = () => render({ toast: toast as never })
    await hook().onSubmit(form('unpaid'))
    await hook().handleConfirm()
    await hook().handleUncreditAndRetry()

    const shown = await onScreen(toast)
    expect(shown.title).toBe('uncredit_and_register_success_title')
    expect(shown.text).toEqual(expect.arrayContaining(['Originalets periodisering startade inte om.', ...WARNINGS.map((warning) => warning.message)]))
  })

  it('a step that failed is in the red ink, a row to look at is not, and both stay for as long as they take to read', async () => {
    warned([WARNINGS[0]!])
    expect(await register({}, 'unpaid', null)).toMatchObject({ variant: 'destructive', duration: TOAST_DEFAULT_MS })

    store.slots.length = 0
    warned([{ ...WARNINGS[2]!, message: 'Se över raden. '.repeat(20) }])
    const look = await register({}, 'unpaid', null)
    expect(look.variant).toBeUndefined()
    expect(look.duration).toBe(TOAST_MAX_MS)
  })

  it('says a registration with nothing to warn about as before', async () => {
    const shown = await register({}, 'unpaid', null)
    expect(shown).toMatchObject({ title: 'invoice_registered_title', description: 'arrival_number_label' })
    expect(shown).not.toHaveProperty('duration')
    expect(shown.variant).toBeUndefined()
  })
})
