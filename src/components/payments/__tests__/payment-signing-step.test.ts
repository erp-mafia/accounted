import { describe, expect, it, vi } from 'vitest'
import { followSigning, nextSigningStep, type PaymentSigningCalls, type ShownSigning } from '../payment-signing-step'
import type { PaymentOrder, PaymentsAvailability } from '../payments-client'

const order = (id: string, over: Partial<PaymentOrder> = {}) =>
  ({
    id,
    status: 'draft',
    payee_check: 'known',
    cash_account_id: 'account-1',
    currency: 'SEK',
    amount: 100,
    requested_execution_date: '2027-01-15',
    batch_id: null,
    ...over,
  }) as PaymentOrder

const ON = { available: true, accounts: [], signer_known: true } as unknown as PaymentsAvailability

/** A company whose orders wait as given; approving moves its drafts on, with `after` on top. */
function company(orders: PaymentOrder[], { availability = ON, after = {} }: { availability?: PaymentsAvailability; after?: Partial<PaymentOrder> } = {}) {
  let held = orders
  const calls = {
    availability: vi.fn(async () => availability),
    waiting: vi.fn(async () => held),
    approve: vi.fn(async (ids: string[]) => {
      held = held.map((o) => (ids.includes(o.id) ? { ...o, status: 'approved' as const, ...after } : o))
    }),
  } satisfies PaymentSigningCalls
  return calls
}

const ask = (orderIds: string[], over = {}) => ({ title: 'Skatt', orderIds, ...over })

describe('nextSigningStep', () => {
  it('approves the drafts and starts the BankID over the payments as the person approved them', async () => {
    const calls = company([order('o2'), order('other'), order('o1')])
    const step = await nextSigningStep(ask(['o1', 'o2']), calls)

    expect(calls.approve).toHaveBeenCalledExactlyOnceWith(['o1', 'o2'])
    expect(step).toMatchObject({ kind: 'sign', autoStart: true })
    expect(step.kind === 'sign' && step.orders.map((o) => [o.id, o.status])).toEqual([
      ['o1', 'approved'],
      ['o2', 'approved'],
    ])
  })

  it('signs payments already approved without approving them again', async () => {
    const calls = company([order('o1', { status: 'approved' })])
    expect(await nextSigningStep(ask(['o1']), calls)).toMatchObject({ kind: 'sign', autoStart: true })
    expect(calls.approve).not.toHaveBeenCalled()
  })

  it.each(['new', 'changed'] as const)('approves nothing to a %s account: the person confirms it first', async (payee_check) => {
    const calls = company([order('o1'), order('o2', { payee_check }), order('o3', { status: 'approved' })])
    const step = await nextSigningStep(ask(['o1', 'o2', 'o3']), calls)
    expect(step.kind === 'confirm' && step.orders.map((o) => o.id)).toEqual(['o1', 'o2'])
    expect(calls.approve).not.toHaveBeenCalled()

    const only = company([order('o1', { payee_check })])
    expect((await nextSigningStep(ask(['o1'], { approveOnly: true }), only)).kind).toBe('confirm')
    expect(only.approve).not.toHaveBeenCalled()
  })

  it('lists the payments before the BankID when there is something the person has not seen', async () => {
    const listed = async (orders: PaymentOrder[], over = {}, after = {}) => {
      const step = await nextSigningStep(ask(['o1'], over), company(orders, { after }))
      return step.kind === 'sign' && !step.autoStart
    }
    expect(await listed([order('o1')], { reviewFirst: true })).toBe(true)
    expect(await listed([order('o1')], {}, { requested_execution_date: '2027-01-18' })).toBe(true)
    expect(await listed([order('o1')], {}, { possible_duplicates: [{ code: 'possible_duplicate' }] as PaymentOrder['possible_duplicates'] })).toBe(true)
    expect(await listed([order('o1', { status: 'approved', looks_paid: [{}] as PaymentOrder['looks_paid'] })])).toBe(true)
    // An empty list of warnings is no warning.
    expect(await listed([order('o1')], {}, { possible_duplicates: [], looks_paid: [] })).toBe(false)
  })

  it('approves and stops there for Godkänn utan att signera', async () => {
    const calls = company([order('o1')])
    expect(await nextSigningStep(ask(['o1'], { approveOnly: true }), calls)).toEqual({ kind: 'approved' })
    expect(calls.approve).toHaveBeenCalledExactlyOnceWith(['o1'])
    expect(calls.availability).not.toHaveBeenCalled()
  })

  it('leaves what one BankID cannot sign to Betalningar, approved', async () => {
    for (const other of [{ cash_account_id: 'account-2' }, { currency: 'EUR' }]) {
      const calls = company([order('o1'), order('o2', other)])
      expect(await nextSigningStep(ask(['o1', 'o2']), calls)).toEqual({ kind: 'elsewhere', reason: 'apart' })
      expect(calls.approve).toHaveBeenCalledOnce()
    }
    const off = company([order('o1')], { availability: { ...ON, available: false } })
    expect(await nextSigningStep(ask(['o1']), off)).toEqual({ kind: 'elsewhere', reason: 'unavailable' })
  })

  it('approves nothing when one of the payments waits no more', async () => {
    const calls = company([order('o1')])
    expect(await nextSigningStep(ask(['o1', 'gone']), calls)).toEqual({ kind: 'elsewhere', reason: 'moved_on' })
    expect(calls.approve).not.toHaveBeenCalled()
  })

  it('hands a refused call on as it was answered', async () => {
    const refusal = new Error('refused')
    const calls = company([order('o1')])
    calls.approve.mockRejectedValueOnce(refusal)
    expect(await nextSigningStep(ask(['o1']), calls)).toEqual({ kind: 'failed', error: refusal })
  })
})

describe('followSigning', () => {
  /** Follows a request, keeping what was put on screen. */
  function follow(request: Parameters<typeof followSigning>[0], calls: PaymentSigningCalls) {
    const steps: Array<ShownSigning | null> = []
    let over = false
    const done = followSigning(request, (shown) => steps.push(shown), calls).then(() => {
      over = true
    })
    const at = (kind: string) =>
      vi.waitFor(() => {
        const last = steps.at(-1)
        if (last?.step.kind !== kind) throw new Error(`still at ${last?.step.kind}`)
        return last
      })
    return { steps, done, at, isOver: () => over }
  }

  it('shows that it reads, then the signing, and is over once closed', async () => {
    const { steps, done, at, isOver } = follow(ask(['o1']), company([order('o1')]))
    expect(steps[0]?.step.kind).toBe('reading')
    const signing = await at('sign')
    expect(isOver()).toBe(false)
    signing.close()
    await done
    expect(steps.at(-1)).toBeNull()
  })

  it('goes on to the BankID once the accounts are confirmed, though the dialog then closes itself', async () => {
    const calls = company([order('o1', { payee_check: 'new' })])
    const { done, at, isOver } = follow(ask(['o1'], { reviewFirst: true }), calls)
    const confirm = await at('confirm')
    // As ApprovePaymentOrdersDialog does: approved, then closed.
    await calls.approve(['o1'])
    confirm.confirmed()
    confirm.close()
    const signing = await at('sign')
    expect(isOver()).toBe(false)
    // Every payment was on screen when it was confirmed.
    expect(signing.step).toMatchObject({ autoStart: true })
    signing.close()
    await done
  })

  it('opens nothing after the person closed it while it was read', async () => {
    const { steps, done } = follow(ask(['o1']), company([order('o1')]))
    steps[0]!.close()
    await done
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(steps.map((shown) => shown?.step.kind ?? null)).toEqual(['reading', null])
  })

  it('shows nothing for Godkänn utan att signera that goes through', async () => {
    const { steps, done } = follow(ask(['o1'], { approveOnly: true }), company([order('o1')]))
    await done
    expect(steps).toEqual([null])
  })
})
