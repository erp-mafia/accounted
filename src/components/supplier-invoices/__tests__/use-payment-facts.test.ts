import { describe, expect, it } from 'vitest'
import { paymentFactsToRead } from '../use-payment-facts'
import { NO_PAYMENT_PROOF, type SupplierInvoicePaymentFacts } from '@/lib/supplier-invoices/payment-facts'

const TODAY = '2026-12-16'
const fact = (proof: Partial<SupplierInvoicePaymentFacts['proof']>): SupplierInvoicePaymentFacts => ({
  id: 'x',
  status: 'overdue',
  currency: 'SEK',
  proof: { ...NO_PAYMENT_PROOF, ...proof },
})

describe('paymentFactsToRead: the cache is keyed on the invoice and on the coverage its proof stood on', () => {
  const held = new Map([['a', 'v1'], ['b', 'v1'], ['c', 'v1']])
  it('reads what is new or changed, and a claim whose bank feeds are no longer fresh', () => {
    const facts = {
      a: fact({ searched_without_hit: true, searched_until: '2026-12-18' }),
      b: fact({ searched_without_hit: true, searched_until: '2026-12-15' }),
      c: fact({}),
    }
    const wanted = [
      { id: 'a', version: 'v1' },
      { id: 'b', version: 'v1' },
      { id: 'c', version: 'v2' },
      { id: 'd', version: 'v1' },
    ]
    expect(paymentFactsToRead(wanted, held, facts, TODAY).map((w) => w.id)).toEqual(['b', 'c', 'd'])
  })
})
