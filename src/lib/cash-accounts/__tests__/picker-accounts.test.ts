import { expect, it } from 'vitest'
import { cashAccountsForPicker } from '../picker-accounts'

const previous = { id: 'old', company_id: 'company-a', enabled: true, balance: 100 }
const active = { id: 'new', company_id: 'company-b', enabled: true, balance: 200 }
const archived = { id: 'archive', company_id: 'company-b', enabled: false, balance: 300 }
it('shows no stale fallback while an unseeded company loads', () => {
  expect(cashAccountsForPicker([previous], 'company-b', 'all')).toEqual([])
  expect(cashAccountsForPicker([previous], null, 'all')).toEqual([])
})
it('keeps only the active company even if the previous source remains selected', () => {
  expect(cashAccountsForPicker([previous, active], 'company-b', 'acct:old')).toEqual([active])
})
it('keeps an archived account only while it is the active company selected source', () => {
  expect(cashAccountsForPicker([active, archived], 'company-b', 'all')).toEqual([active])
  expect(cashAccountsForPicker([active, archived], 'company-b', 'acct:archive')).toEqual([active, archived])
})
