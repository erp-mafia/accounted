import { describe, expect, it, vi } from 'vitest'
import { runPayInBank, type PayInBankDeps, type PayInBankStep } from '../pay-in-bank-flow'

const ID = 'si-1'
const invoice = { supplier_invoice_number: 'F-1', payment_reference: null, payee_bankgiro: '5050-1055', status: 'registered', payment_already_booked: false, total: 645, remaining_amount: 645, currency: 'SEK', due_date: '2099-01-20', supplier: { name: 'Exempel AB' } }

function deps(stage: { batch: unknown; payment_order: unknown; provider_handoff?: unknown } | undefined, over: { closed?: () => boolean; setTick?: (id: string) => Promise<boolean>; invoice?: object } = {}) {
  const reads: Record<string, unknown> = {
    [`/api/supplier-invoices/${ID}`]: over.invoice ?? invoice,
    [`/api/supplier-invoices/${ID}/payee`]: { hold: null },
    [`/api/supplier-invoices/lifecycle?ids=${ID}`]: { stages: stage ? { [ID]: stage } : {} },
  }
  // vi.fn cannot carry readJson's generic signature, so the mock is typed as the dependency it stands in for.
  const readJson = vi.fn(async (url: string) => reads[url])
  return {
    readJson: readJson as unknown as PayInBankDeps['readJson'],
    setTick: vi.fn(over.setTick ?? (async () => true)),
    closed: over.closed ?? (() => false),
  }
}
const run = async (d: ReturnType<typeof deps>) => {
  const steps: PayInBankStep[] = []
  await runPayInBank({ inboxItemId: 'item-1', supplierInvoiceId: ID }, d, (step) => steps.push(step))
  return steps
}
const nothing = { batch: null, payment_order: null }

describe('runPayInBank', () => {
  it('shows what to type in the bank before the tick is written, then says it was set', async () => {
    let release: (ok: boolean) => void = () => {}
    const d = deps(nothing, { setTick: () => new Promise<boolean>((resolve) => (release = resolve)) })
    const steps: PayInBankStep[] = []
    const done = runPayInBank({ inboxItemId: 'item-1', supplierInvoiceId: ID }, d, (step) => steps.push(step))
    await vi.waitFor(() => expect(steps).toHaveLength(1))
    expect(steps[0]).toMatchObject({ status: 'ready', covered: null, tick: 'writing', details: { account: { kind: 'bankgiro' } } })
    release(true)
    await done
    expect(steps[1]).toMatchObject({ status: 'ready', tick: 'set' })
    expect(d.setTick).toHaveBeenCalledWith(ID)
  })

  it('writes nothing once the dialog has closed while it read', async () => {
    let closed = false
    const d = deps(nothing, { closed: () => closed })
    vi.mocked(d.readJson).mockImplementation(async <T,>(url: string) => {
      closed = true
      return (url.includes('lifecycle') ? { stages: { [ID]: nothing } } : url.endsWith('/payee') ? { hold: null } : invoice) as T
    })
    expect(await run(d)).toEqual([])
    expect(d.setTick).not.toHaveBeenCalled()
  })

  it.each([
    ['an open bank payment order', { batch: null, payment_order: { id: 'o-1', status: 'approved' } }, 'bank_order'],
    ['a signed one', { batch: null, payment_order: { id: 'o-1', status: 'accepted' } }, 'bank_order'],
    ['a payment file', { batch: { id: 'b-1' }, payment_order: null }, 'payment_file'],
    ['a payment provider', { batch: null, payment_order: null, provider_handoff: { provider_name: 'Exempelbetal' } }, 'payment_provider'],
  ])('sets no tick and says where the payment is when %s carries the invoice', async (_name, stage, covered) => {
    const d = deps(stage)
    const steps = await run(d)
    expect(steps).toEqual([expect.objectContaining({ status: 'ready', covered, tick: 'skipped' })])
    expect(d.setTick).not.toHaveBeenCalled()
  })

  it.each([
    ['before', '2099-01-20'],
    ['also after', '2020-01-20'],
  ])('says that somebody pays it in the bank already, %s its due date, and sets no tick again', async (_name, due_date) => {
    const d = deps(nothing, { invoice: { ...invoice, due_date, bank_entered_at: '2026-12-29T10:00:00Z' } })
    expect(await run(d)).toEqual([expect.objectContaining({ status: 'ready', covered: 'by_hand', tick: 'skipped' })])
    expect(d.setTick).not.toHaveBeenCalled()
  })

  it('says that the books hold a payment of it already, also of one somebody pays in the bank, and sets no tick', async () => {
    for (const bank_entered_at of [null, '2026-12-29T10:00:00Z']) {
      const d = deps(nothing, { invoice: { ...invoice, payment_already_booked: true, bank_entered_at } })
      expect(await run(d)).toEqual([expect.objectContaining({ status: 'ready', covered: 'booked', tick: 'skipped' })])
      expect(d.setTick).not.toHaveBeenCalled()
    }
  })

  it('names the payment provider that holds the invoice, as its hand-over gives it', async () => {
    const steps = await run(deps({ batch: null, payment_order: null, provider_handoff: { provider_name: 'Exempelbetal' } }))
    expect(steps[0]).toMatchObject({ covered: 'payment_provider', providerName: 'Exempelbetal', tick: 'skipped' })
  })

  it.each([
    ['the supplier card', {}, { clearing_number: '6000', account_number: '123 456 789' }, '6000 123456789'],
    ['the invoice before the card', { payee_clearing: '6001', payee_account: '987654321' }, { clearing_number: '6000', account_number: '123456789' }, '6001 987654321'],
    ['the card, written as one text', {}, { bank_account: '6000-123456789' }, '6000 123456789'],
    ['digits that cannot be told apart', {}, { bank_account: '6000123456789' }, null],
    ['neither', {}, {}, null],
  ])('gives the account number to pay a supplier without a giro to: %s', async (_name, stated, card, account) => {
    const steps = await run(deps(nothing, { invoice: { ...invoice, payee_bankgiro: null, ...stated, supplier: { name: 'Exempel AB', ...card } } }))
    expect(steps[0]).toMatchObject({ status: 'ready', details: { account: account === null ? null : { kind: 'bank_account', value: account } } })
  })

  it.each([
    ['the lifecycle', undefined, invoice],
    ['the books', nothing, { ...invoice, payment_already_booked: null }],
  ])('fails without a tick when what pays the invoice could not be read: %s', async (_name, stage, read) => {
    const d = deps(stage, { invoice: read })
    expect(await run(d)).toEqual([{ status: 'failed', supplierInvoiceId: ID }])
    expect(d.setTick).not.toHaveBeenCalled()
  })
})
