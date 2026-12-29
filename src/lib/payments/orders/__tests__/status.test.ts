import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BANK_ENDED_PROVIDER_STATUSES,
  BANK_HELD_PAYMENT_ORDER_STATUSES,
  countsAsUsedBankPayment,
  canMovePaymentOrder,
  isCancelledWithoutTheBank,
  isBankConfirming,
  isKeptInStoppedSigning,
  isNotFoundAtBank,
  isOpenPaymentOrder,
  OPEN_PAYMENT_ORDER_CANDIDATE_STATUSES,
  PAYMENT_ORDER_STATUSES,
  PAYMENT_ORDER_TRANSITIONS,
  seenAtBankAt,
  SIGNING_FINISHED_BATCH_STATUSES,
  type PaymentOrderStatus,
} from '../status'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const MIGRATION = readFileSync(join(MIGRATIONS, '20261010090000_payment_orders.sql'), 'utf8')

/** The body the database runs: that of the newest migration that defines the function. */
function functionBody(signature: string): string {
  const start = `CREATE OR REPLACE FUNCTION public.${signature}`
  const file = readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .reverse()
    .find((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes(start))
  const body = readFileSync(join(MIGRATIONS, file!), 'utf8').split(start)[1]!
  return body.slice(0, body.indexOf('\n$$;'))
}
const lifecycleBody = () => functionBody('enforce_payment_order_lifecycle()')

/** The CASE arms of enforce_payment_order_lifecycle(): OLD.status -> allowed NEW.status list. */
function transitionsFromSql(): Record<string, string[]> {
  const fn = lifecycleBody()
  const out: Record<string, string[]> = {}
  for (const match of fn.matchAll(/WHEN '(\w+)' THEN ARRAY\[([^\]]*)\]/g)) {
    out[match[1]!] = [...match[2]!.matchAll(/'(\w+)'/g)].map((m) => m[1]!)
  }
  return out
}

describe('payment order statuses', () => {
  it('lists the same statuses as the table CHECK', () => {
    const check = MIGRATION.match(/status\s+text NOT NULL DEFAULT 'draft' CHECK \(status IN \(([^)]*)\)\)/)
    expect(check).not.toBeNull()
    const sqlStatuses = [...check![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1])
    expect(sqlStatuses).toEqual([...PAYMENT_ORDER_STATUSES])
  })

  it('mirrors the transitions the database trigger allows', () => {
    const sql = transitionsFromSql()
    for (const status of PAYMENT_ORDER_STATUSES) {
      const expected = sql[status] ?? [] // final statuses fall to the ELSE arm: nothing
      expect([...PAYMENT_ORDER_TRANSITIONS[status]].sort(), status).toEqual([...expected].sort())
    }
  })

  it('holds a signing for finished on the statuses the trigger does', () => {
    const finished = lifecycleBody().match(/b\.signed_at IS NOT NULL OR b\.status IN \(([^)]*)\)/)
    expect(finished).not.toBeNull()
    expect([...finished![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort()).toEqual([...SIGNING_FINISHED_BATCH_STATUSES].sort())
  })

  it('holds a payment for ended by the bank on the codes the trigger does', () => {
    const ended = lifecycleBody().match(/NEW\.provider_status, ''\)\) NOT IN \(([^)]*)\)/)
    expect(ended).not.toBeNull()
    expect([...ended![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort()).toEqual([...BANK_ENDED_PROVIDER_STATUSES].sort())
  })

  it('never lets a final status move', () => {
    for (const from of ['executed', 'rejected', 'cancelled', 'failed'] as PaymentOrderStatus[]) {
      for (const to of PAYMENT_ORDER_STATUSES) {
        expect(canMovePaymentOrder(from, to)).toBe(from === to)
      }
    }
  })

  it('treats an executed order as open until its debit is matched', () => {
    expect(isOpenPaymentOrder({ status: 'executed', supplier_invoice_payment_id: null })).toBe(true)
    expect(isOpenPaymentOrder({ status: 'executed', supplier_invoice_payment_id: 'pay-1' })).toBe(false)
    expect(isOpenPaymentOrder({ status: 'draft' })).toBe(true)
    expect(isOpenPaymentOrder({ status: 'awaiting_second_signer' })).toBe(true)
    expect(isOpenPaymentOrder({ status: 'rejected' })).toBe(false)
    expect(isOpenPaymentOrder({ status: 'cancelled' })).toBe(false)
    expect(isOpenPaymentOrder({ status: 'failed' })).toBe(false)
  })

  it('keeps the open-order read in step with the partial unique index', () => {
    const index = MIGRATION.slice(MIGRATION.indexOf('uq_payment_orders_open_per_supplier_invoice'))
    const open = [...index.slice(0, index.indexOf(';')).matchAll(/'(\w+)'/g)].map((m) => m[1])
    expect([...OPEN_PAYMENT_ORDER_CANDIDATE_STATUSES].sort()).toEqual([...new Set(open)].sort())
    for (const status of OPEN_PAYMENT_ORDER_CANDIDATE_STATUSES) {
      // Every candidate is open for at least one order, so the read never drops an open order.
      expect(isOpenPaymentOrder({ status, supplier_invoice_payment_id: null })).toBe(true)
    }
  })
})

describe('isBankConfirming', () => {
  it('is an order still awaiting_signature in a signing that finished: the bank has not confirmed it yet', () => {
    expect(isBankConfirming({ status: 'awaiting_signature' }, 'signed')).toBe(true)
    expect(isBankConfirming({ status: 'awaiting_signature' }, 'awaiting_second_signer')).toBe(true)
  })

  it('is not while the BankID still runs, nor for an order that moved on, nor one whose outcome is unknown', () => {
    expect(isBankConfirming({ status: 'awaiting_signature' }, 'awaiting_signature')).toBe(false)
    expect(isBankConfirming({ status: 'awaiting_signature' }, null)).toBe(false)
    expect(isBankConfirming({ status: 'accepted' }, 'signed')).toBe(false)
    expect(isBankConfirming({ status: 'submitted' }, 'signed')).toBe(false)
    expect(isBankConfirming({ status: 'awaiting_signature', outcome_unknown_at: '2026-10-16T12:15:00Z' }, 'signed')).toBe(false)
  })
})

describe('isKeptInStoppedSigning', () => {
  // Unsigned at the bank (RCVD) after a signing that stopped and whose cancel the bank refused.
  const kept = { status: 'submitted', provider_payment_id: 'pay-1', outcome_unknown_at: null, batch_id: 'batch-1' }

  it('is a payment the bank kept unsigned in a signing that stopped: nothing moves it on, a person cancels it', () => {
    expect(isKeptInStoppedSigning(kept, 'failed')).toBe(true)
  })

  it('is not the same payment in a signing nobody is in (Signera igen), nor one still being signed or signed', () => {
    expect(isKeptInStoppedSigning(kept, 'created')).toBe(false)
    for (const batch of ['awaiting_signature', 'signed', 'awaiting_second_signer', null, undefined]) {
      expect(isKeptInStoppedSigning(kept, batch)).toBe(false)
    }
    for (const status of ['awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed', 'cancelled', 'rejected', 'failed', 'approved']) {
      expect(isKeptInStoppedSigning({ ...kept, status }, 'failed')).toBe(false)
    }
  })

  it('is not an order of that signing the bank holds nothing for, or whose outcome is unknown (settled with Hantera)', () => {
    expect(isKeptInStoppedSigning({ ...kept, provider_payment_id: null }, 'failed')).toBe(false)
    expect(isKeptInStoppedSigning({ ...kept, outcome_unknown_at: '2026-12-08T12:35:08Z' }, 'failed')).toBe(false)
    expect(isKeptInStoppedSigning({ ...kept, batch_id: null }, 'failed')).toBe(false)
  })
})

describe('isNotFoundAtBank', () => {
  const NOT_FOUND = '2026-12-18T14:00:00Z'
  const lost = (overrides: Partial<Parameters<typeof seenAtBankAt>[0]> = {}) => ({
    status: 'accepted', provider_payment_id: 'pay-1', provider_status_at: '2026-12-18T13:45:00Z', provider_not_found_at: NOT_FOUND, seen_at_bank_at: null, ...overrides,
  })

  it('is a payment the bank was given and has said since its last real answer that it does not find, signed or not', () => {
    for (const status of PAYMENT_ORDER_STATUSES) {
      expect(isNotFoundAtBank(lost({ status })), status).toBe(['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'].includes(status))
    }
    expect(isNotFoundAtBank(lost({ provider_status_at: null }))).toBe(true)
  })

  it('is not one the bank has answered about since, nor one it was never given or always found', () => {
    for (const provider_status_at of [NOT_FOUND, '2026-12-18T14:00:00.001Z']) expect(isNotFoundAtBank(lost({ provider_status_at }))).toBe(false)
    expect(isNotFoundAtBank(lost({ provider_payment_id: null }))).toBe(false)
    expect(isNotFoundAtBank(lost({ provider_not_found_at: null }))).toBe(false)
  })

  it('is seen in the online bank once a person said so, until the bank loses it anew', () => {
    const SEEN = '2026-12-19T08:00:00Z'
    expect(seenAtBankAt(lost())).toBeNull()
    expect(seenAtBankAt(lost({ seen_at_bank_at: SEEN }))).toBe(SEEN)
    expect(seenAtBankAt(lost({ seen_at_bank_at: SEEN, provider_not_found_at: '2026-12-20T08:00:00Z' }))).toBeNull()
    // Found by the bank since: there is nothing to have seen.
    expect(seenAtBankAt(lost({ seen_at_bank_at: SEEN, provider_status_at: '2026-12-20T08:00:00Z' }))).toBeNull()
  })

  it('is the rule the database stops a second payment by: payments_not_found_at_bank()', () => {
    const body = functionBody('payments_not_found_at_bank(p_company_id uuid)')
    const held = body.match(/po\.status IN \(([^)]*)\)/)
    expect([...(held?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1]).sort()).toEqual([...BANK_HELD_PAYMENT_ORDER_STATUSES].sort())
    expect(body).toContain('po.provider_payment_id IS NOT NULL')
    expect(body).toContain("po.provider_not_found_at > coalesce(po.provider_status_at, '-infinity')")
    expect(body).toContain('coalesce(po.seen_at_bank_at >= po.provider_not_found_at, false)')
  })
})

describe('isCancelledWithoutTheBank', () => {
  it('is a payment the bank had, cancelled here, that the bank has not said it ended', () => {
    const cancelled = { status: 'cancelled', provider_payment_id: 'op-1', provider_status: 'RCVD' }
    expect(isCancelledWithoutTheBank(cancelled)).toBe(true)
    expect(isCancelledWithoutTheBank({ ...cancelled, provider_status: null })).toBe(true)
    for (const provider_status of BANK_ENDED_PROVIDER_STATUSES) expect(isCancelledWithoutTheBank({ ...cancelled, provider_status })).toBe(false)
    expect(isCancelledWithoutTheBank({ ...cancelled, provider_payment_id: null })).toBe(false)
    for (const status of ['rejected', 'failed', 'submitted', 'accepted']) expect(isCancelledWithoutTheBank({ ...cancelled, status })).toBe(false)
  })
})

describe('countsAsUsedBankPayment', () => {
  it('counts every order still alive and every signed one, never one that ended unpaid unsigned', () => {
    expect(countsAsUsedBankPayment({ status: 'submitted', signed_at: null })).toBe(true)
    expect(countsAsUsedBankPayment({ status: 'accepted', signed_at: '2026-11-11T08:45:48.164Z' })).toBe(true)
    expect(countsAsUsedBankPayment({ status: 'executed', signed_at: null })).toBe(true)
    expect(countsAsUsedBankPayment({ status: 'rejected', signed_at: '2026-11-11T08:45:48.164Z' })).toBe(true)
    for (const status of ['rejected', 'cancelled', 'failed']) {
      expect(countsAsUsedBankPayment({ status, signed_at: null })).toBe(false)
    }
  })
})
