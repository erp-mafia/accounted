import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { checkRecipient, listTransferRecipients, mergeRecipients } from '../recipients'
const row = (name: string, clearing: string | null, account: string | null) => ({ name, clearing, account })
describe('transfer recipients', () => {
  it('lists one entry per account and prefers the employee, whom payouts need to find, then the saved one', () => {
    const list = mergeRecipients([{ id: 's1', ...row('Saved', '9751', '1234567') }], [row('Anna Ek', '6000', '5555555')], [row('Anna supplier', '6000', '5555555'), row('Supplier', '9751', '123 4567'), row('Beta', '6000', '7654321')],
      [row('Earlier', '6000', '7654321'), row('Alfa', '8000', '1111111')])
    expect(list.map(r => [r.name, r.source, r.id])).toEqual([['Alfa', 'previous', null], ['Anna Ek', 'employee', null], ['Beta', 'supplier', null], ['Saved', 'saved', 's1']])
  })
  it('keeps an employee an employee when the account is saved too', () => {
    expect(mergeRecipients([{ id: 's1', ...row('Saved', '9751', '1234567') }], [row('Anna Ek', '9751', '1234567')], [], []))
      .toEqual([expect.objectContaining({ name: 'Anna Ek', source: 'employee' })])
  })
  it('leaves out an account that cannot be paid', () => {
    expect(mergeRecipients([], [row('Employee', '9751', null)], [row('No clearing', null, '1234567'), row('Bad', '12', '1234567')], [])).toEqual([])
  })
  it('lists an active employee with a bank account, and nothing else from the card', async () => {
    const { supabase, calls } = createTableMockSupabase({ transfer_recipients: { data: [] }, suppliers: { data: [] }, payment_orders: { data: [] },
      employees: { data: [{ first_name: 'Anna', last_name: 'Ek', clearing_number: '9751', bank_account_number: '1234567' }] } })
    expect(await listTransferRecipients(supabase as never, 'company-1')).toEqual([
      { key: '9751-1234567', source: 'employee', id: null, name: 'Anna Ek', clearing: '9751', account: '1234567' }])
    const employees = calls.filter(call => call.table === 'employees')
    expect(employees).toContainEqual(expect.objectContaining({ method: 'select', args: ['first_name, last_name, clearing_number, bank_account_number'] }))
    expect(employees).toContainEqual(expect.objectContaining({ method: 'eq', args: ['company_id', 'company-1'] }))
    expect(employees).toContainEqual(expect.objectContaining({ method: 'eq', args: ['is_active', true] }))
  })
  it('tells a known account from a changed one and a new name', () => {
    const paid = [{ payee_name: 'Anna Ek', payee_clearing: '9751', payee_account: '1234567' }]
    expect(checkRecipient({ name: ' anna ek', clearing: '9751', account: '1234567' }, paid)).toEqual({ status: 'known' })
    expect(checkRecipient({ name: 'Anna Ek', clearing: '9751', account: '7654321' }, paid)).toEqual({ status: 'changed', previous: '9751-1234567' })
    expect(checkRecipient({ name: 'Bo', clearing: '9751', account: '1234567' }, paid)).toEqual({ status: 'new' })
  })
})
