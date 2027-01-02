import { describe, expect, it } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import {
  approvalAsReadBy,
  DECLARED_PAY_WITHHELD,
  mayHoldItsLink,
  namesPay,
  PAYROLL_PROPOSAL_WITHHELD,
  PAYROLL_REFUSAL_WITHHELD,
  previewAsReadBy,
  proposalAsReadBy,
  proposalPartAsReadBy,
  readsProposal,
  receiptAsReadBy,
} from '../readable-proposal'
import { joinTitleValues, localizedValue, mapTitleText, stagedTitle, titleWithin, type StagedTitle } from '../staged-title'

const LISTS = ['pending_operations:read', 'pending_operations:approve', 'payroll:write', 'bookkeeping:write', 'reports:read']
const READS = [...LISTS, 'payroll:read']

describe('readsProposal', () => {
  it('asks payroll:read of a payroll proposal, whatever else the key holds', () => {
    for (const type of ['set_run_salary', 'register_absence', 'vacation_year_close', 'prepare_salary_payment_orders']) {
      expect(readsProposal(LISTS, { operation_type: type }), type).toBe(false)
      expect(readsProposal([], { operation_type: type }), type).toBe(false)
      expect(readsProposal(READS, { operation_type: type }), type).toBe(true)
    }
  })

  it('asks nothing of another proposal, or of a person in the app', () => {
    for (const type of ['create_voucher', 'create_supplier', 'submit_agi', '', null]) expect(readsProposal([], { operation_type: type }), String(type)).toBe(true)
    for (const person of [null, undefined]) expect(readsProposal(person, { operation_type: 'set_run_salary' })).toBe(true)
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

  it('leaves who is paid out of what a staging answers: the salaries prepared as bank payments, and nothing else of them', () => {
    const anna = { employee_id: 'e-1', name: 'Anna Andersson', amount: 31250 }
    const salaries = { period: '2026-12', total: 31250, confirmation_required: { status: 'booked' }, payees: [{ ...anna, masked_account: '8327-****7890' }], correction: { overpaid: [anna], open: [] } }
    const told = { employee_id: null, name: 'Anställd', amount: 31250 }
    expect(previewAsReadBy(LISTS, 'prepare_salary_payment_orders', salaries)).toStrictEqual({ ...salaries, payees: [{ ...told, masked_account: '****' }], correction: { overpaid: [told], open: [] } })
    for (const reader of [READS, null, undefined]) expect(previewAsReadBy(reader, 'prepare_salary_payment_orders', salaries)).toBe(salaries)
    // Another payroll staging is answered as it is, and who an approval pays is cut in the same way.
    const sent = { monthly_salary: 43900 }
    expect(previewAsReadBy(LISTS, 'set_run_salary', sent)).toBe(sent)
    const payment = { payee: { name: 'Anna Andersson', label: '8327-****7890', source: 'employee' }, amount: 31250 }
    expect(previewAsReadBy(LISTS, 'approve_payment_orders', payment)).toStrictEqual({ payee: { name: 'Anställd', label: '****', source: 'employee' }, amount: 31250 })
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
    // One that is no payroll proposal is not called one.
    expect(proposalAsReadBy(LISTS, { operation_type: 'create_agreement', title: 'Avtal Anna', agreement_kind: 'employment' }).title).toBe('Förslag')
  })
})

describe('approvalAsReadBy', () => {
  const PAY = { operation_type: 'set_run_salary' }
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
    expect(approvalAsReadBy(LISTS, PAY, committed)).toStrictEqual({
      status: 'committed',
      operation_id: 'op-1',
      operation_status: 'committed',
      idempotency_replay: true,
      data: { withheld: PAYROLL_PROPOSAL_WITHHELD },
      warning: PAYROLL_PROPOSAL_WITHHELD,
    })
    expect(approvalAsReadBy(LISTS, PAY, refused)).toStrictEqual({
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
    expect(approvalAsReadBy(LISTS, PAY, { ...refused, error_code: 'PERIOD_LOCKED' }).error).toBe(words)
  })

  it('leaves every other answer as it is', () => {
    expect(approvalAsReadBy(READS, PAY, refused)).toBe(refused)
    expect(approvalAsReadBy(undefined, PAY, refused)).toBe(refused)
    expect(approvalAsReadBy([], { operation_type: 'create_voucher' }, committed)).toBe(committed)
  })
})

describe('an approval of a bank payment to an employee', () => {
  const KEY = ['pending_operations:read', 'pending_operations:approve', 'suppliers:write', 'payroll:write']
  const salary = { payment_order_id: 'order-1', payee_name: 'Anna Andersson', payee_account: '8327-****7890', reason: 'first_salary', amount: 31250 }
  const invoice = { ...salary, payment_order_id: 'order-2', payee_name: 'Derome Bygg AB', payee_account: 'BG 5050-1055', reason: 'new_account' }
  const title = stagedTitle('k')`Godkänn betalning till obekräftat konto: ${'Anna Andersson'}`
  const row = (payment_orders: unknown[], overrides: Record<string, unknown> = {}) => ({
    id: 'op-1',
    operation_type: 'approve_payment_orders_new_payee',
    title: title.text,
    title_i18n: title.message as unknown,
    preview_data: { payment_orders, total_amount: 31250 },
    result_data: { approved_payment_order_ids: ['order-1'] },
    agent_reason: 'Annas första lön',
    rejection_reason: 'Anna har bytt konto',
    ...overrides,
  })

  it('is told without who is paid and why, to a key without payroll:read', () => {
    const { title_i18n: _message, ...stored } = row([salary])
    expect(proposalAsReadBy(KEY, row([salary]))).toStrictEqual({
      ...stored,
      title: 'Godkänn betalning till obekräftat konto: …',
      preview_data: { payment_orders: [{ ...salary, payee_name: 'Anställd', payee_account: '****' }], total_amount: 31250 },
      agent_reason: null,
      rejection_reason: null,
    })
    // So is the note whoever approves them may leave, in the preview.
    const noted = (orders: unknown[]) => ({ preview_data: { payment_orders: orders, approval_note: 'Annas lön' } })
    expect(proposalAsReadBy(KEY, row([], noted([salary]))).preview_data).toMatchObject({ approval_note: null })
    expect(proposalAsReadBy(KEY, row([], noted([invoice]))).preview_data).toMatchObject({ approval_note: 'Annas lön' })
    // The agent's own approval names its payments by their number alone.
    const agents = { operation_type: 'approve_payment_orders', title: 'Godkänn bankbetalning: 1 betalning', preview_data: { payment_orders: [{ payee: { name: 'Anna Andersson', label: '8327-****7890', source: 'employee' } }] } }
    expect(proposalAsReadBy(KEY, agents)).toStrictEqual({ ...agents, preview_data: { payment_orders: [{ payee: { name: 'Anställd', label: '****', source: 'employee' } }] } })
  })

  it('is told whole to a key with payroll:read and to a person, and so is one that pays nobody employed', () => {
    const { title_i18n: _message, ...stored } = row([salary])
    for (const reader of [[...KEY, 'payroll:read'], null, undefined]) expect(proposalAsReadBy(reader, row([salary]))).toStrictEqual(stored)
    const { title_i18n: _other, ...others } = row([invoice])
    expect(proposalAsReadBy(KEY, row([invoice]))).toStrictEqual(others)
  })

  it('is known by the payments a door selects in place of the preview, which it does not answer', () => {
    const listed = (payment_orders?: unknown) => {
      const { preview_data: _preview, result_data: _result, ...columns } = row([])
      return payment_orders === undefined ? columns : { ...columns, payment_orders }
    }
    expect(proposalAsReadBy(KEY, listed([salary]))).toStrictEqual({ id: 'op-1', operation_type: 'approve_payment_orders_new_payee', title: 'Godkänn betalning till obekräftat konto: …', agent_reason: null, rejection_reason: null })
    expect(proposalAsReadBy(KEY, listed([invoice]))).toMatchObject({ title: title.text, agent_reason: 'Annas första lön' })
    expect(proposalAsReadBy(KEY, listed([invoice]))).not.toHaveProperty('payment_orders')
    // A door that selects neither may have read an employee's.
    expect(proposalAsReadBy(KEY, listed())).toMatchObject({ agent_reason: null })
  })

  it('is staged and approved with the same words', () => {
    const answer = { status: 'failed', operation_id: 'op-1', data: null, details: { accounts: [{ payee_name: 'Anna Andersson', payee_account: '8327-****7890', payee_source: 'employee' }] } }
    const told = { ...answer, details: { accounts: [{ payee_name: 'Anställd', payee_account: '****', payee_source: 'employee' }] } }
    for (const type of ['approve_payment_orders', 'approve_payment_orders_new_payee']) {
      expect(approvalAsReadBy(KEY, { operation_type: type }, answer)).toStrictEqual(told)
      expect(proposalPartAsReadBy(KEY, type, answer)).toStrictEqual(told)
      expect(proposalPartAsReadBy(null, type, answer)).toBe(answer)
    }
    expect(proposalPartAsReadBy(KEY, 'create_voucher', answer)).toBe(answer)
  })
})

describe('a request that somebody signs a bank payment to an employee', () => {
  const KEY = ['pending_operations:read', 'suppliers:write', 'payroll:write']
  const URL = 'https://app.accounted.se/betala/the-token'
  const title = stagedTitle('k')`Skicka betallänk till ${'anna@example.se'}`
  const order = (payee_source: string) => ({ payment_order_id: `order-${payee_source}`, payee_source })
  const row = (payment_orders?: unknown[]) => ({
    id: 'op-1',
    operation_type: 'request_payment_signature',
    title: title.text,
    title_i18n: title.message as unknown,
    preview_data: { payees: ['Derome Bygg AB', 'Anna Andersson'], total_amount: 31250, note: 'Annas lön', ...(payment_orders ? { payment_orders } : {}) },
    result_data: { url: URL } as unknown,
    agent_reason: 'Annas första lön',
  })
  const PAID = row([order('supplier'), order('employee')])
  const told = { id: 'op-1', operation_type: 'request_payment_signature', title: 'Skicka betallänk till …', agent_reason: null }
  const WITHHELD = { withheld: PAYROLL_PROPOSAL_WITHHELD }

  it('is told as a payroll proposal is, and so is one that does not say whose payments it is about', () => {
    for (const request of [PAID, row()]) expect(proposalAsReadBy(KEY, request)).toStrictEqual({ ...told, preview_data: WITHHELD, result_data: WITHHELD })
    // A door that lists it selects its payments, or nothing of them.
    const { preview_data: _preview, result_data: _result, ...listed } = PAID
    for (const payments of [{ payment_orders: [order('employee')] }, { payment_orders: null }, {}]) expect(proposalAsReadBy(KEY, { ...listed, ...payments })).toStrictEqual(told)
  })

  it('is told whole to a key with payroll:read and to a person, and so is one that pays nobody employed', () => {
    const { title_i18n: _message, ...stored } = PAID
    for (const reader of [[...KEY, 'payroll:read'], null, undefined]) expect(proposalAsReadBy(reader, PAID)).toStrictEqual(stored)
    const invoices = row([order('supplier')])
    const { title_i18n: _other, ...others } = invoices
    expect(proposalAsReadBy(KEY, invoices)).toStrictEqual(others)
    expect(readsProposal(KEY, { operation_type: 'request_payment_signature', payment_orders: [order('supplier')] })).toBe(true)
  })

  it('is approved without the link, whose page names who is paid', () => {
    const answer = { status: 'committed', operation_id: 'op-1', data: { url: URL } }
    expect(approvalAsReadBy(KEY, PAID, answer)).toStrictEqual({ status: 'committed', operation_id: 'op-1', data: WITHHELD })
    expect(approvalAsReadBy(KEY, row([order('supplier')]), answer)).toBe(answer)
    expect(approvalAsReadBy([...KEY, 'payroll:read'], PAID, answer)).toBe(answer)
  })
})

describe('mayHoldItsLink', () => {
  it('takes payroll:read of a link to a proposal that says who is paid, and nothing of another', () => {
    const approval = (reason: string) => ({ operation_type: 'approve_payment_orders_new_payee', preview_data: { payment_orders: [{ payee_name: 'Anna', reason }] } })
    for (const reader of [READS, null, undefined]) expect(mayHoldItsLink(reader, approval('first_salary'))).toBe(true)
    expect(mayHoldItsLink(LISTS, approval('first_salary'))).toBe(false)
    expect(mayHoldItsLink(LISTS, approval('new_account'))).toBe(true)
  })
})

describe('a proposal about an employment agreement', () => {
  const KEY = ['pending_operations:read', 'companies:write', 'payroll:write']
  const title = stagedTitle('k')`Registrera avtal: ${'Anställningsavtal Anna Andersson'}`
  const row = (kind: string) => ({
    id: 'op-1',
    operation_type: 'create_agreement',
    title: title.text,
    title_i18n: title.message as unknown,
    preview_data: { action: 'create', agreement_kind: kind, agreement: { kind, amount: 43900 } } as unknown,
    result_data: null as unknown,
    agent_reason: 'Anna börjar i januari',
  })

  it('is told as a payroll proposal is, by its preview, by what it became, and by the kind a door selects', () => {
    const told = { id: 'op-1', operation_type: 'create_agreement', title: 'Registrera avtal: …', agent_reason: null }
    expect(proposalAsReadBy(KEY, row('employment'))).toStrictEqual({ ...told, preview_data: { withheld: PAYROLL_PROPOSAL_WITHHELD }, result_data: null })
    expect(proposalAsReadBy(KEY, { ...row('rental'), result_data: { kind: 'employment', amount: 43900 } })).toMatchObject({ result_data: { withheld: PAYROLL_PROPOSAL_WITHHELD } })
    const { preview_data: _preview, result_data: _result, ...columns } = row('employment')
    expect(proposalAsReadBy(KEY, { ...columns, agreement_kind: 'employment' })).toStrictEqual(told)
    for (const type of ['update_agreement', 'end_agreement']) expect(namesPay({ ...row('employment'), operation_type: type }), type).toBe(true)
  })

  it('may be one when it does not say which kind it is about: it was staged before it did', () => {
    const before = (agreement?: unknown) => ({ operation_type: 'create_agreement', preview_data: { action: 'create', ...(agreement ? { agreement } : {}) } })
    expect(namesPay(before())).toBe(true)
    expect(namesPay(before({ kind: 'employment' }))).toBe(true)
    expect(namesPay(before({ kind: 'rental' }))).toBe(false)
    expect(namesPay({ operation_type: 'update_agreement', agreement_kind: null })).toBe(true)
    expect(namesPay({ operation_type: 'update_agreement', agreement_kind: 'rental' })).toBe(false)
    expect(namesPay({ ...before(), result_data: { kind: 'rental' } })).toBe(false)
  })

  it('so is a fact about one: every other fact is told, and says no kind when it is about the company', () => {
    const fact = (agreement_kind?: string) => ({ id: 'op-1', operation_type: 'arkiv_propose_fact', preview_data: { value: '43 900', rationale: 'Anna', ...(agreement_kind ? { agreement_kind } : {}) } })
    expect(proposalAsReadBy(KEY, fact('employment'))).toStrictEqual({ ...fact(), preview_data: { withheld: PAYROLL_PROPOSAL_WITHHELD } })
    for (const other of [fact('rental'), fact()]) expect(proposalAsReadBy(KEY, other)).toStrictEqual(other)
  })

  it('is told whole to a key with payroll:read and to a person, and so is any other agreement', () => {
    const { title_i18n: _message, ...stored } = row('employment')
    for (const reader of [[...KEY, 'payroll:read'], null, undefined]) expect(proposalAsReadBy(reader, row('employment'))).toStrictEqual(stored)
    const { title_i18n: _other, ...others } = row('rental')
    expect(proposalAsReadBy(KEY, row('rental'))).toStrictEqual(others)
    // The kind decides it for the proposals about an agreement alone.
    expect(namesPay({ ...row('employment'), operation_type: 'create_supplier' })).toBe(false)
  })

  it('is approved with the same words', () => {
    const answer = { status: 'committed', operation_id: 'op-1', data: { agreement_id: 'agr-1', kind: 'employment', amount: 43900 } }
    expect(approvalAsReadBy(KEY, row('employment'), answer)).toStrictEqual({ status: 'committed', operation_id: 'op-1', data: { withheld: PAYROLL_PROPOSAL_WITHHELD } })
    expect(approvalAsReadBy([...KEY, 'payroll:read'], row('employment'), answer)).toBe(answer)
    const rental = { ...answer, data: { ...answer.data, kind: 'rental' } }
    expect(approvalAsReadBy(KEY, row('rental'), rental)).toBe(rental)
    // It became one after it was proposed: the answer says so.
    expect(approvalAsReadBy(KEY, row('rental'), answer)).toMatchObject({ data: { withheld: PAYROLL_PROPOSAL_WITHHELD } })
    // Refused, it answers no agreement: the proposal says which kind it was.
    const refused = { status: 'failed', operation_id: 'op-1', error: 'Anna har redan ett avtal' }
    expect(approvalAsReadBy(KEY, row('employment'), refused)).toStrictEqual({ ...refused, error: PAYROLL_REFUSAL_WITHHELD })
    expect(approvalAsReadBy(KEY, row('rental'), refused)).toBe(refused)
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
