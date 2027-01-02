import { describe, expect, it } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import {
  approvalAsReadBy,
  DECLARED_PAY_WITHHELD,
  PAYROLL_PROPOSAL_WITHHELD,
  PAYROLL_REFUSAL_WITHHELD,
  previewAsReadBy,
  proposalAsReadBy,
  readsProposal,
  receiptAsReadBy,
} from '../readable-proposal'
import { joinTitleValues, localizedValue, mapTitleText, stagedTitle, titleWithin, type StagedTitle } from '../staged-title'

const LISTS = ['pending_operations:read', 'pending_operations:approve', 'payroll:write', 'bookkeeping:write', 'reports:read']
const READS = [...LISTS, 'payroll:read']

describe('readsProposal', () => {
  it('asks payroll:read of a payroll proposal, whatever else the key holds', () => {
    for (const type of ['set_run_salary', 'register_absence', 'vacation_year_close', 'prepare_salary_payment_orders']) {
      expect(readsProposal(LISTS, type), type).toBe(false)
      expect(readsProposal([], type), type).toBe(false)
      expect(readsProposal(READS, type), type).toBe(true)
    }
  })

  it('asks nothing of another proposal, or of a person in the app', () => {
    for (const type of ['create_voucher', 'create_supplier', 'submit_agi', '', null, undefined]) expect(readsProposal([], type), String(type)).toBe(true)
    for (const person of [null, undefined]) expect(readsProposal(person, 'set_run_salary')).toBe(true)
  })
})

describe('proposalAsReadBy', () => {
  const title = stagedTitle('set_run_salary')`Sätt månadens lön: ${'Anna Andersson'} ${'41 250'} kr → ${'43 900'} kr`
  const told = {
    id: 'op-1',
    company_id: 'company-1',
    operation_number: 128,
    batch_id: 'batch-1',
    operation_type: 'set_run_salary',
    status: 'rejected',
    risk_level: 'medium',
    rejection_category: 'wrong_amount',
    actor_type: 'api_key',
    actor_id: 'key-1',
    actor_label: 'Lönekopplingen',
    user_id: 'user-1',
    trace_id: 'trace-1',
    created_at: '2026-12-29T09:00:00Z',
    resolved_at: '2026-12-29T09:05:00Z',
  }
  const row = {
    ...told,
    title: title.text,
    title_i18n: title.message as unknown,
    preview_data: { monthly_salary: 43900 },
    result_data: { monthly_salary: 43900 },
    agent_reason: 'Anna får högre lön',
    rejection_reason: 'Fel belopp',
  }

  it('tells a key without payroll:read that a payroll proposal is there, and which scope reads the rest', () => {
    expect(proposalAsReadBy(LISTS, row)).toStrictEqual({
      ...told,
      title: 'Sätt månadens lön: …',
      preview_data: { withheld: PAYROLL_PROPOSAL_WITHHELD },
      result_data: { withheld: PAYROLL_PROPOSAL_WITHHELD },
      agent_reason: null,
      rejection_reason: null,
    })
    expect(PAYROLL_PROPOSAL_WITHHELD).toContain('payroll:read')
  })

  it('answers every other reader the row as stored, without the title’s message', () => {
    const { title_i18n: _message, ...stored } = row
    expect(proposalAsReadBy(READS, row)).toStrictEqual(stored)
    expect(proposalAsReadBy(null, row)).toStrictEqual(stored)
    expect(proposalAsReadBy(undefined, row)).toStrictEqual(stored)
    expect(proposalAsReadBy([], { ...row, operation_type: 'create_voucher' })).toStrictEqual({ ...stored, operation_type: 'create_voucher' })
  })

  it('keeps the columns a door read, adds none, and gives no column that nobody listed', () => {
    expect(proposalAsReadBy(LISTS, { operation_type: 'set_run_salary', result_data: null, preview_data: null })).toStrictEqual({
      operation_type: 'set_run_salary',
      result_data: null,
      preview_data: null,
    })
    const other = proposalAsReadBy(LISTS, { ...row, params: { monthly_salary: 43900 }, document_name: 'Lön Anna.pdf' })
    expect(other).toMatchObject({ params: null, document_name: null })
    expect(JSON.stringify(other)).not.toMatch(/Anna|43.?900/)
  })

  it('holds back of an AGI filing its preview alone: it states the pay that is declared', () => {
    const preview_data = { period: '2026-12', employee_count: 1, total_gross: 43900 }
    const { title_i18n: _message, ...stored } = { ...row, operation_type: 'submit_agi', preview_data, result_data: { signing_url: 'https://skv.test/sign' } }
    const filing = { ...stored, title_i18n: title.message as unknown }
    expect(proposalAsReadBy(LISTS, filing)).toStrictEqual({ ...stored, preview_data: { withheld: DECLARED_PAY_WITHHELD } })
    expect(DECLARED_PAY_WITHHELD).toContain('payroll:read')
    for (const reader of [READS, null, undefined]) expect(proposalAsReadBy(reader, filing)).toStrictEqual(stored)
    // The same preview as the staging answers it, and another filing's.
    expect(previewAsReadBy(LISTS, 'submit_agi', preview_data)).toStrictEqual({ withheld: DECLARED_PAY_WITHHELD })
    expect(previewAsReadBy(READS, 'submit_agi', preview_data)).toBe(preview_data)
    expect(previewAsReadBy([], 'submit_vat_declaration', preview_data)).toBe(preview_data)
    expect(previewAsReadBy([], 'submit_agi', null)).toBeNull()
  })

  const titleOf = (staged: StagedTitle, text = staged.text) =>
    proposalAsReadBy(LISTS, { operation_type: 'set_run_salary', title: text, title_i18n: staged.message as unknown }).title

  it('ends a title where its first value begins', () => {
    expect(titleOf(stagedTitle('k')`Registrera frånvaro för ${'Anna'} (${'sjuk'})`)).toBe('Registrera frånvaro för …')
    expect(titleOf(stagedTitle('k')`Registrera löneunderlag (${'3 rader'}, ${'januari'})`)).toBe('Registrera löneunderlag …')
    expect(titleOf(stagedTitle('k')`Lägg till lönebeskedsrad: Textrad "${'Lön Anna'}"`)).toBe('Lägg till lönebeskedsrad: Textrad …')
    // A title of fixed words alone is told whole.
    expect(titleOf(stagedTitle('k')`Skicka lönebesked`)).toBe('Skicka lönebesked')
  })

  it('takes a nested title’s own values as values, and its fixed words as words', () => {
    const line = stagedTitle('line')`${'Bonus Anna'} (${'5 000'} kr)`
    expect(titleOf(stagedTitle('k')`Lägg till lönebeskedsrad: ${line}`)).toBe('Lägg till lönebeskedsrad: …')
    const unknown = stagedTitle('unknown')`okänd anställd`
    expect(titleOf(stagedTitle('k')`Sätt månadens lön: ${unknown} ${'41 250'} kr`)).toBe('Sätt månadens lön: okänd anställd …')
    expect(titleOf(stagedTitle('k')`Ny löneart: ${localizedValue('Jour', 'On call')}`)).toBe('Ny löneart: …')
    expect(titleOf(stagedTitle('k')`Uppdatera: ${joinTitleValues(['Anna', stagedTitle('n')`ny lön ${'43 900'}`])}`)).toBe('Uppdatera: …')
  })

  it('calls it a payroll proposal when its fixed words are not known', () => {
    const cut = 'Löneförslag'
    expect(titleOf(stagedTitle('k')`${'Anna'} får ${'43 900'} kr`)).toBe(cut)
    expect(titleOf(stagedTitle('k')`Ny lön: ${''}${'43 900'}`)).toBe(cut)
    // Staged before titles had a message, or with one this code did not write.
    for (const message of [null, undefined, 'x', {}, { key: 'Sätt lön' }, { key: 'k', values: [1] }]) {
      expect(proposalAsReadBy(LISTS, { operation_type: 'set_run_salary', title: title.text, title_i18n: message as unknown }).title).toBe(cut)
    }
    // A value the stored text does not hold: the text was changed after the tag wrote it.
    expect(titleOf(title, 'Sätt månadens lön: ANNA 43 900 kr')).toBe(cut)
    expect(titleOf(mapTitleText(stagedTitle('k')`Ny lön  för ${'Anna  Andersson'}`, (text) => text.replace(/\s+/g, ' ')))).toBe(cut)
    expect(titleOf(titleWithin(20, 'Anna Andersson-Lundqvist', (value) => stagedTitle('k')`Ny lön för ${value}`))).toBe('Ny lön för …')
  })
})

describe('approvalAsReadBy', () => {
  const committed = {
    status: 'committed',
    operation_id: 'op-1',
    warning: '43 900 kr är mer än förra månaden',
    data: { monthly_salary: 43900 },
    operation_status: 'committed',
    idempotency_replay: true,
    message: 'Already committed.',
  }
  const refused = {
    status: 'failed',
    operation_id: 'op-1',
    operation_type: 'set_run_salary',
    company_id: 'company-1',
    company_name: 'Testbolaget AB',
    risk_level: 'medium',
    error: 'Anna har redan 43 900 kr',
    message_en: 'Anna already has 43 900 kr',
    remediation: { description: 'Anna' },
    error_code: 'NOT_A_REGISTERED_CODE',
    auto_rejected: true,
    operation_status: 'rejected',
    posted_ids: { journal_entry_id: 'entry-1' },
    next: { description: 'Anna' },
  }

  it('tells a key without payroll:read where a payroll proposal landed, by codes and ids alone', () => {
    expect(approvalAsReadBy(LISTS, 'set_run_salary', committed)).toStrictEqual({
      status: 'committed',
      operation_id: 'op-1',
      operation_status: 'committed',
      idempotency_replay: true,
      data: { withheld: PAYROLL_PROPOSAL_WITHHELD },
      warning: PAYROLL_PROPOSAL_WITHHELD,
    })
    expect(approvalAsReadBy(LISTS, 'set_run_salary', refused)).toStrictEqual({
      status: 'failed',
      operation_id: 'op-1',
      operation_type: 'set_run_salary',
      company_id: 'company-1',
      company_name: 'Testbolaget AB',
      risk_level: 'medium',
      error: PAYROLL_REFUSAL_WITHHELD,
      error_code: 'NOT_A_REGISTERED_CODE',
      auto_rejected: true,
      operation_status: 'rejected',
    })
  })

  it('says why in the registry’s words when the code has an entry', () => {
    const { message_sv: words } = getErrorEntry('PERIOD_LOCKED')!
    expect(approvalAsReadBy(LISTS, 'set_run_salary', { ...refused, error_code: 'PERIOD_LOCKED' }).error).toBe(words)
  })

  it('leaves every other answer as it is', () => {
    expect(approvalAsReadBy(READS, 'set_run_salary', refused)).toBe(refused)
    expect(approvalAsReadBy(undefined, 'set_run_salary', refused)).toBe(refused)
    expect(approvalAsReadBy([], 'create_voucher', committed)).toBe(committed)
  })
})

describe('receiptAsReadBy', () => {
  const receipt = (operationType: string | null) => ({
    receipt_id: 'receipt-1',
    proposed_by: operationType ? { operation_type: operationType } : null,
    agent_reason: 'Anna får högre lön',
  })

  it("answers the agent's reason as the proposal it came from is read", () => {
    // A proposal that is no longer there may have been a payroll one.
    for (const type of ['book_salary_run', null]) {
      expect(receiptAsReadBy(LISTS, receipt(type))).toStrictEqual({ ...receipt(type), agent_reason: null })
      for (const reader of [READS, null, undefined]) expect(receiptAsReadBy(reader, receipt(type))).toStrictEqual(receipt(type))
    }
    expect(receiptAsReadBy([], receipt('create_voucher'))).toStrictEqual(receipt('create_voucher'))
  })
})
