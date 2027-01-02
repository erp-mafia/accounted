/**
 * What a person's click on the card in an AI client may decide, on a
 * connection that may not approve itself. The sweeps hold every operation
 * type, also one added later, against what Accounted itself says of it: what
 * is approved in its review there, and what its sentence says cannot be
 * undone, is told to somebody else or is for the person to answer for, is
 * never decided by a click in the client.
 */
import { describe, expect, it } from 'vitest'
import { approvesInReview } from '@/components/pending-operations/vocabulary'
import { REGISTER_BOOKED_INVOICE_MODE } from '@/lib/invoices/register-booked-invoice-mode'
import sv from '@/messages/sv.json'
import { decidableByClientClick } from '../client-click'
import { APPEND_IF_IMPORTED } from '../inbox-proposal-actor'
import { OPERATION_RISK_TIERS, PENDING_OPERATION_TYPES, requiresWebApproval } from '../risk-tiers'

const tierOf = (type: string) => OPERATION_RISK_TIERS[type]
const click = (operation_type: string, rest: { risk_level?: string | null; params?: Record<string, unknown> } = {}) =>
  decidableByClientClick({ operation_type, risk_level: tierOf(operation_type), params: {}, ...rest })

describe('decidableByClientClick', () => {
  it.each(['categorize_transaction', 'create_voucher', 'mark_invoice_paid', 'create_supplier_invoice_from_inbox', 'create_customer', 'create_invoice'])(
    'takes %s, which Accounted approves on its row',
    (type) => {
      expect(click(type)).toBe(true)
    },
  )

  it('leaves to Accounted whatever Accounted approves in the review of the proposal, and whatever only a person in the app approves', () => {
    const clickable = PENDING_OPERATION_TYPES.filter((type) => click(type))
    expect(clickable.filter((type) => approvesInReview({ operation_type: type, risk_level: tierOf(type) }))).toEqual([])
    expect(clickable.filter((type) => requiresWebApproval(type, {}))).toEqual([])
  })

  // A verifikat "kan inte ändras i efterhand, bara rättas": that is a booking, which the card takes.
  it.each([
    ['cannot be taken back', /inte (?:ångras|tas bort|tas tillbaka)|går inte att ångra|permanent|aldrig ändras|för gott|kan inte ändras(?! i efterhand)|med en ny anteckning/i, 10],
    ['is told to somebody outside the company', /får veta|(?<!(?:inget|ingenting) )skickas (?:till|åtgärden)|mejlas|publiceras/i, 4],
    ['is something the person answers for', /intygar|bekräftar du|godkänn bara när/i, 3],
  ])('leaves to Accounted every type whose own sentence there says that it %s', (_what, says, atLeast) => {
    const sentences = sv.pending as unknown as Record<string, unknown>
    const found = PENDING_OPERATION_TYPES.filter((type) => {
      const sentence = sentences[`warning_${type}`]
      return typeof sentence === 'string' && says.test(sentence)
    })
    // The sentences are there to be read: an empty sweep would prove nothing.
    expect(found.length).toBeGreaterThanOrEqual(atLeast)
    expect(found.filter((type) => click(type))).toEqual([])
  })

  it('leaves to Accounted what is sent, filed, deleted or withdrawn, by the first word of its type', () => {
    const sentOrGone = PENDING_OPERATION_TYPES.filter((type) => /^(?:send|submit|file|request|remind|delete|remove|cancel|undo|strike|revoke)_/.test(type))
    expect(sentOrGone).toEqual(expect.arrayContaining(['send_invoice', 'submit_vat_declaration', 'delete_draft_invoice', 'undo_sie_import']))
    expect(sentOrGone.filter((type) => click(type))).toEqual([])
  })

  it.each([
    'bank_feed_invite',
    'book_collection_settlement',
    'update_recurring_schedule',
    'link_credit_note_to_invoice',
    'register_share_event',
    'create_capital_change',
    'confirm_beneficial_owners',
    'hold_corporate_meeting',
    'create_fiscal_period',
    'prepare_salary_payment_orders',
    'mark_salary_run_paid',
    'set_rd_deduction_month',
    'create_employee',
    'approve_supplier_invoice',
    'run_year_end',
    'lock_period',
    'create_grant',
  ])('leaves %s to Accounted', (type) => {
    expect(tierOf(type)).toBeDefined()
    expect(click(type)).toBe(false)
  })

  it.each(['create_invoice', 'create_supplier_invoice_from_inbox'])('leaves %s to Accounted when it registers an invoice that is booked already: nothing takes it back', (type) => {
    expect(click(type)).toBe(true)
    expect(click(type, { params: { mode: REGISTER_BOOKED_INVOICE_MODE } })).toBe(false)
  })

  it('reads the params: a schedule that sends by itself, a mailed SIE file', () => {
    expect(click('create_recurring_schedule', { params: { auto_send: false } })).toBe(true)
    expect(click('create_recurring_schedule', { params: { auto_send: true } })).toBe(false)
    expect(click('import_sie')).toBe(true)
    expect(click('import_sie', { params: { on_existing_year: APPEND_IF_IMPORTED } })).toBe(false)
  })

  it('goes by the stricter of the tier it was staged with and the one it has now', () => {
    // Staged as high, medium in the table: nothing says what it does, so it is final.
    expect(click('create_customer', { risk_level: 'high' })).toBe(false)
    // Staged as low, high in the table.
    expect(click('run_year_end', { risk_level: 'low' })).toBe(false)
    expect(click('approve_supplier_invoice', { risk_level: null })).toBe(false)
  })

  it('leaves a type it does not know to Accounted', () => {
    for (const type of ['', 'toString', 'constructor', 'brand_new_operation']) {
      expect(decidableByClientClick({ operation_type: type, risk_level: 'low', params: {} })).toBe(false)
    }
  })
})
