import { describe, expect, it, vi } from 'vitest'
import { runPayInBank, type PayInBankDeps, type PayInBankStep } from '../pay-in-bank-flow'

const ID = 'si-1'
const invoice = { supplier_invoice_number: 'F-1', payment_reference: null, payee_bankgiro: '5050-1055', status: 'registered', total: 645, remaining_amount: 645, currency: 'SEK', due_date: '2099-01-20', supplier: { name: 'Exempel AB' } }

function deps(stage: { batch: unknown; payment_order: unknown; provider_handoff?: unknown } | undefined, over: { closed?: () => boolean; setTick?: (id: string) => Promise<boolean> } = {}) {
  const reads: Record<string, unknown> = {
    [`/api/supplier-invoices/${ID}`]: invoice,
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

  it('names the payment provider that holds the invoice, as its hand-over gives it', async () => {
    const steps = await run(deps({ batch: null, payment_order: null, provider_handoff: { provider_name: 'Exempelbetal' } }))
    expect(steps[0]).toMatchObject({ covered: 'payment_provider', providerName: 'Exempelbetal', tick: 'skipped' })
  })

  it('fails without a tick when what pays the invoice could not be read', async () => {
    const d = deps(undefined)
    expect(await run(d)).toEqual([{ status: 'failed', supplierInvoiceId: ID }])
    expect(d.setTick).not.toHaveBeenCalled()
  })
})
