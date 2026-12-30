import { describe, it, expect } from 'vitest'
import {
  approvalConsequence,
  cannotBeUndone,
  getRiskLevel,
  isHighRisk,
  OPERATION_RISK_TIERS,
  PENDING_OPERATION_TYPES,
  requiresWebApproval,
} from '../risk-tiers'
import { APPEND_IF_IMPORTED } from '../inbox-proposal-actor'

describe('risk-tiers', () => {
  it('classifies all currently-staged op types', () => {
    // Op types that exist in the pending_operations CHECK constraint today.
    const knownOps = [
      'categorize_transaction',
      'create_customer',
      'create_invoice',
      'mark_invoice_paid',
      'send_invoice',
      'mark_invoice_sent',
      'match_transaction_invoice',
    ]
    for (const op of knownOps) {
      expect(OPERATION_RISK_TIERS).toHaveProperty(op)
    }
  })

  it('treats sending invoices and marking paid as high risk', () => {
    expect(getRiskLevel('send_invoice')).toBe('high')
    expect(getRiskLevel('mark_invoice_paid')).toBe('high')
    expect(getRiskLevel('mark_invoice_sent')).toBe('high')
  })

  it('treats period close, year-end, and SIE import as high risk', () => {
    expect(getRiskLevel('close_period')).toBe('high')
    expect(getRiskLevel('lock_period')).toBe('high')
    expect(getRiskLevel('run_year_end')).toBe('high')
    expect(getRiskLevel('import_sie')).toBe('high')
    expect(getRiskLevel('set_opening_balances')).toBe('high')
  })

  it('treats customer creation as low risk (no booking impact)', () => {
    expect(getRiskLevel('create_customer')).toBe('low')
  })

  it('treats reversible bookings as medium risk', () => {
    expect(getRiskLevel('categorize_transaction')).toBe('medium')
    expect(getRiskLevel('match_transaction_invoice')).toBe('medium')
    expect(getRiskLevel('create_invoice')).toBe('medium')
    expect(getRiskLevel('uncategorize_transaction')).toBe('medium')
  })

  it('defaults unknown op types to high (fail-safe)', () => {
    expect(getRiskLevel('totally_unknown_op')).toBe('high')
    expect(isHighRisk('totally_unknown_op')).toBe(true)
  })

  it('isHighRisk returns true only for high-risk ops', () => {
    expect(isHighRisk('send_invoice')).toBe(true)
    expect(isHighRisk('create_customer')).toBe(false)
    expect(isHighRisk('categorize_transaction')).toBe(false)
  })

  // Phase 4: arbitrary-line bookkeeping primitives. These accept any account
  // and any amount from the caller, so they're HIGH despite being structurally
  // similar to uncategorize_transaction (which is medium).
  it('treats arbitrary-line voucher primitives as high risk', () => {
    expect(getRiskLevel('create_voucher')).toBe('high')
    expect(getRiskLevel('correct_entry')).toBe('high')
    expect(isHighRisk('create_voucher')).toBe(true)
    expect(isHighRisk('correct_entry')).toBe(true)
  })

  // Recurring schedules are medium (the commit only writes a template), but
  // auto_send=true turns the schedule into indefinite outbound email with no
  // per-send approval: the same external side-effect that makes one-off
  // send_invoice high.
  it('escalates recurring schedules to high when params carry auto_send: true', () => {
    expect(getRiskLevel('create_recurring_schedule')).toBe('medium')
    expect(getRiskLevel('update_recurring_schedule')).toBe('medium')

    expect(getRiskLevel('create_recurring_schedule', { auto_send: true })).toBe('high')
    expect(getRiskLevel('update_recurring_schedule', { auto_send: true })).toBe('high')
    expect(isHighRisk('create_recurring_schedule', { auto_send: true })).toBe(true)
    expect(isHighRisk('update_recurring_schedule', { auto_send: true })).toBe(true)
  })

  it('only a literal auto_send === true escalates, and only for schedule ops', () => {
    expect(getRiskLevel('create_recurring_schedule', { auto_send: false })).toBe('medium')
    expect(getRiskLevel('create_recurring_schedule', {})).toBe('medium')
    // Truthy-but-not-true values (a 'true' string from a sloppy caller) do
    // not escalate: the staged param is a boolean by schema, and anything
    // else must fail closed at validation, not silently change tiers here.
    expect(getRiskLevel('update_recurring_schedule', { auto_send: 'true' })).toBe('medium')
    // Moving a schedule to another customer without sending auto_send stays
    // medium, as the update operation's pitfall says, even when the schedule
    // already sends automatically.
    expect(getRiskLevel('update_recurring_schedule', { schedule_id: 's1', customer_id: 'c2' })).toBe('medium')
    // auto_send on an unrelated op neither raises nor lowers its tier.
    expect(getRiskLevel('create_customer', { auto_send: true })).toBe('low')
    expect(getRiskLevel('send_invoice', { auto_send: false })).toBe('high')
  })
})

describe('requiresWebApproval (collections)', () => {
  it('keeps handing an invoice over to collection high risk and for a person in the web UI', () => {
    expect(getRiskLevel('open_collection_case')).toBe('high')
    expect(getRiskLevel('collection_case_action')).toBe('high')
    expect(requiresWebApproval('open_collection_case', { invoice_id: 'x' })).toBe(true)
  })

  it('keeps the daily collections batch high risk (no bulk approval, typed confirmation) and for a person in the web UI', () => {
    expect(getRiskLevel('collections_daily_batch')).toBe('high')
    expect(requiresWebApproval('collections_daily_batch', { items: [] })).toBe(true)
    expect(requiresWebApproval('collections_daily_batch', null)).toBe(true)
  })

  it('lets an agent approve the case actions that serve the case, never the escalations', () => {
    for (const action of ['pause', 'resume', 'withdraw', 'dispute', 'already_paid', 'decline_legal_action']) {
      expect(requiresWebApproval('collection_case_action', { action })).toBe(false)
    }
    for (const action of ['start', 'approve_step', 'confirm_not_paid', 'contest_dispute', 'approve_legal_action']) {
      expect(requiresWebApproval('collection_case_action', { action })).toBe(true)
    }
  })

  it('fails safe on a missing action, and leaves every other type alone', () => {
    expect(requiresWebApproval('collection_case_action', {})).toBe(true)
    expect(requiresWebApproval('collection_case_action', null)).toBe(true)
    expect(requiresWebApproval('send_invoice', { action: 'start' })).toBe(false)
  })
})

describe('requiresWebApproval (an SIE import)', () => {
  it('keeps a file that came in a mail for a person in the web UI, and an import an agent staged as it was', () => {
    expect(requiresWebApproval('import_sie', { on_existing_year: APPEND_IF_IMPORTED })).toBe(true)
    for (const params of [{ on_existing_year: 'append' }, {}, null]) expect(requiresWebApproval('import_sie', params)).toBe(false)
  })
})

describe('approvalConsequence: what approving a high-risk operation does', () => {
  const highTypes = PENDING_OPERATION_TYPES.filter((type) => OPERATION_RISK_TIERS[type] === 'high')

  it('places every high type', () => {
    expect(highTypes.length).toBeGreaterThan(50)
    expect(highTypes.filter((type) => approvalConsequence(type, 'high') === null)).toEqual([])
  })

  it('names nothing below high', () => {
    expect(approvalConsequence('categorize_transaction', 'medium')).toBeNull()
    expect(approvalConsequence('create_customer', 'low')).toBeNull()
    expect(approvalConsequence('create_voucher', null)).toBeNull()
    expect(cannotBeUndone('create_voucher', 'medium')).toBe(false)
  })

  it('books: a verifikat, corrected afterwards, so approved on one press', () => {
    for (const type of ['create_voucher', 'correct_entry', 'reverse_entry', 'bulk_book_transactions', 'bulk_book_inbox_items', 'book_webshop_order', 'book_salary_run']) {
      expect(approvalConsequence(type, 'high'), type).toBe('books')
      expect(cannotBeUndone(type, 'high'), type).toBe(false)
    }
  })

  it('final: sent, filed, closed or deleted, so the second press and "kan inte ångras"', () => {
    for (const type of ['send_invoice', 'send_invoice_peppol', 'submit_vat_declaration', 'submit_agi', 'file_arsredovisning', 'close_period', 'run_year_end', 'delete_draft_invoice', 'open_collection_case', 'strike_document_link']) {
      expect(approvalConsequence(type, 'high'), type).toBe('final')
      expect(cannotBeUndone(type, 'high'), type).toBe(true)
    }
  })

  it('changes: a setting that can be changed again', () => {
    for (const type of ['lock_period', 'unlock_period', 'update_company_tax_profile', 'update_bookkeeping_lock', 'confirm_supplier_payee']) {
      expect(approvalConsequence(type, 'high'), type).toBe('changes')
      expect(cannotBeUndone(type, 'high'), type).toBe(false)
    }
  })

  it('says that a tillskott in the ledger already changes the register and books nothing', () => {
    expect(approvalConsequence('create_shareholder_contribution', 'high', { already_booked: true })).toBe('changes')
    expect(approvalConsequence('create_shareholder_contribution', 'high', { already_booked: false })).toBe('books')
    expect(approvalConsequence('create_shareholder_contribution', 'high')).toBe('books')
  })

  it('treats a high-risk row of a type not high in the table as final', () => {
    // A schedule that emails every run is high by its params only.
    expect(getRiskLevel('create_recurring_schedule', { auto_send: true })).toBe('high')
    expect(approvalConsequence('create_recurring_schedule', 'high')).toBe('final')
    expect(approvalConsequence('an_unknown_type', 'high')).toBe('final')
  })
})
