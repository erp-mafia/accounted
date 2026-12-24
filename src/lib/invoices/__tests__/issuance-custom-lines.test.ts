import { describe, it, expect } from 'vitest'
import { makeInvoice } from '@/tests/helpers'
import { bookingRowsMadeFrom } from '../invoice-as-read'
import { parseCustomIssuanceLines } from '../issuance-custom-lines'

describe('parseCustomIssuanceLines', () => {
  const balanced = [
    { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
    { account_number: '3001', debit_amount: 0, credit_amount: 10000 },
    { account_number: '2611', debit_amount: 0, credit_amount: 2500 },
  ]
  /** The invoice as the route read it. */
  const invoice = { ...makeInvoice({ vat_treatment: 'exempt' }), items: [{ id: 'item-1' }] }

  it('passes through a missing body as no lines', () => {
    expect(parseCustomIssuanceLines(null, invoice)).toEqual({ ok: true, lines: undefined })
    expect(parseCustomIssuanceLines(undefined, invoice)).toEqual({ ok: true, lines: undefined })
  })

  it('accepts a body without lines', () => {
    expect(parseCustomIssuanceLines({}, invoice)).toEqual({ ok: true, lines: undefined })
  })

  it('accepts balanced lines', () => {
    const result = parseCustomIssuanceLines({ lines: balanced }, invoice)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.lines).toHaveLength(3)
  })

  it('takes rows made from the invoice as it is', () => {
    expect(parseCustomIssuanceLines({ lines: balanced, made_from: bookingRowsMadeFrom(invoice) }, invoice)).toMatchObject({ ok: true, lines: balanced })
  })

  it('refuses rows made from the invoice as it was before a change', () => {
    const made_from = bookingRowsMadeFrom(invoice)
    for (const change of [{ items: [{ id: 'item-2' }] }, { vat_treatment: 'reverse_charge' as const }]) {
      const now = { ...invoice, ...change }
      expect(parseCustomIssuanceLines({ lines: balanced, made_from }, now)).toEqual({ ok: false, error: 'invoice_changed' })
      // Without rows of its own the request books what the server makes of the invoice.
      expect(parseCustomIssuanceLines({ made_from }, now)).toEqual({ ok: true, lines: undefined })
    }
  })

  it('rejects malformed bodies via the schema', () => {
    const result = parseCustomIssuanceLines({ lines: [{ account_number: 'x', debit_amount: -1 }] }, invoice)
    expect(result).toMatchObject({ ok: false, error: 'invalid_body' })
  })

  it('rejects fewer than two lines', () => {
    const result = parseCustomIssuanceLines({ lines: [balanced[0]] }, invoice)
    expect(result).toMatchObject({ ok: false, error: 'invalid_body' })
  })

  it('rejects unbalanced lines', () => {
    const result = parseCustomIssuanceLines({
      lines: [balanced[0], { account_number: '3001', debit_amount: 0, credit_amount: 9999 }],
    }, invoice)
    expect(result).toMatchObject({ ok: false, error: 'unbalanced' })
  })

  it('rejects zero-debit entries', () => {
    const result = parseCustomIssuanceLines({
      lines: [
        { account_number: '1510', debit_amount: 0, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 0 },
      ],
    }, invoice)
    expect(result).toMatchObject({ ok: false, error: 'unbalanced' })
  })

  it('rejects sub-öre payloads whose raw sums balance but rounded sums do not', () => {
    const result = parseCustomIssuanceLines({
      lines: [
        { account_number: '1510', debit_amount: 0.004, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0.004, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 0.008 },
      ],
    }, invoice)
    expect(result).toMatchObject({ ok: false, error: 'unbalanced' })
  })

  it('rejects a row carrying both debit and credit', () => {
    const result = parseCustomIssuanceLines({
      lines: [
        { account_number: '1510', debit_amount: 100, credit_amount: 50 },
        { account_number: '3001', debit_amount: 0, credit_amount: 50 },
      ],
    }, invoice)
    expect(result).toMatchObject({
      ok: false,
      error: 'invalid_lines',
      details: { reason: 'both_sides', index: 0 },
    })
  })

  it('rejects 29xx interim accounts', () => {
    const result = parseCustomIssuanceLines({
      lines: [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '2990', debit_amount: 0, credit_amount: 12500 },
      ],
    }, invoice)
    expect(result).toMatchObject({
      ok: false,
      error: 'invalid_lines',
      details: { reason: 'accrual_interim_account', account: '2990' },
    })
  })
})
