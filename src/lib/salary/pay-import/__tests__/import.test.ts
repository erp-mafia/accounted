/**
 * The preview and the commit of a pay file (lib/salary/pay-import/import.ts).
 * The registers' services are mocked (their rules are tested where they
 * live); pinned here is the order: every dry run before any write, the
 * person's choices kept, the pay inputs as the sender's whole truth for the
 * file's dates, and a refusal after an earlier write named as partly written.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const svc = vi.hoisted(() => ({
  upsertWorkedDays: vi.fn(),
  upsertAbsenceRange: vi.fn(),
  upsertPayInputs: vi.fn(),
  deletePayInputs: vi.fn(),
  loadCompanyPayTypes: vi.fn(),
  createSalaryPayType: vi.fn(),
}))

vi.mock('../../worked-days', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../worked-days')>()),
  upsertWorkedDays: svc.upsertWorkedDays,
}))
vi.mock('../../absence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../absence')>()),
  upsertAbsenceRange: svc.upsertAbsenceRange,
}))
vi.mock('../../pay-inputs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../pay-inputs')>()),
  upsertPayInputs: svc.upsertPayInputs,
  deletePayInputs: svc.deletePayInputs,
  loadCompanyPayTypes: svc.loadCompanyPayTypes,
}))
vi.mock('../../pay-types', () => ({ createSalaryPayType: svc.createSalaryPayType }))

import { commitPayImport, previewPayImport } from '../import'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OMAR = '11111111-1111-4111-8111-111111111111'
const LINNEA = '33333333-3333-4333-8333-333333333333'
const OB1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NEW_TYPE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

interface Call {
  table: string
  op: 'select' | 'update' | 'insert'
  values?: unknown
  filters: Array<[string, unknown]>
}

/** A Supabase stand-in: answers the reads from `tables`, records every write. */
function fakeSupabase(tables: Record<string, unknown[]>) {
  const calls: Call[] = []
  const client = {
    from(table: string) {
      const call: Call = { table, op: 'select', filters: [] }
      calls.push(call)
      const builder = {
        select: () => builder,
        update: (values: unknown) => ((call.op = 'update'), (call.values = values), builder),
        insert: (values: unknown) => ((call.op = 'insert'), (call.values = values), builder),
        eq: (column: string, value: unknown) => (call.filters.push([column, value]), builder),
        is: (column: string, value: unknown) => (call.filters.push([column, value]), builder),
        then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
          Promise.resolve({ data: call.op === 'select' ? (tables[table] ?? []) : null, error: null }).then(resolve),
      }
      return builder
    },
  }
  return { client: client as never, calls }
}

const EMPLOYEES = [
  { id: OMAR, first_name: 'Omar', last_name: 'Haddad', employee_number: '117', salary_type: 'hourly', hours_per_week: 40, workdays_per_week: 5 },
  { id: LINNEA, first_name: 'Linnea', last_name: 'Sjö', employee_number: null, salary_type: 'hourly', hours_per_week: 30, workdays_per_week: 5 },
]

const CSV =
  'Anstnr;Datum;Kod;Antal;Belopp\n' +
  '117;2026-11-14;ARB;7,5;\n' +
  '117;2026-11-03;SJK;8;\n' +
  '117;2026-11-14;OB1;5,5;\n' +
  '107;2026-11-20;410;;1500\n'

const DECISIONS = {
  codes: { '410': { create: { code: 'BON', name: 'Bonus', item_type: 'bonus' } } },
  employees: { '107': { employee_id: LINNEA, save_number: true } },
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never
const ctx = (client: never) => ({ supabase: client, companyId: COMPANY_ID, log })

/** The bonus pay type DECISIONS creates, as createSalaryPayType's dry run answers it. */
const BON_PREVIEW = {
  id: null,
  company_id: COMPANY_ID,
  code: 'BON',
  name: 'Bonus',
  item_type: 'bonus',
  account_number: null,
  default_unit_price: null,
  is_active: true,
  employee_reportable: false,
}

beforeEach(() => {
  vi.clearAllMocks()
  svc.loadCompanyPayTypes.mockResolvedValue({
    ok: true,
    payTypes: [{ id: OB1, code: 'OB1', name: 'OB kväll', item_type: 'other', account_number: null, default_unit_price: 38.5, is_active: true }],
  })
  svc.upsertWorkedDays.mockImplementation(async (_s, args) => ({ ok: true, data: { count: args.days.length, days: [] } }))
  svc.upsertAbsenceRange.mockResolvedValue({ ok: true, data: { count: 1, hours_per_day: 8, days: [] } })
  svc.upsertPayInputs.mockImplementation(async (_s, args) => ({
    ok: true,
    data: {
      count: args.request.rows.length,
      deleted_count: 2,
      rows: args.dryRun
        ? args.request.rows.map((r: { employee_id: string; quantity?: number; amount?: number }) => ({
            employee_id: r.employee_id,
            amount: r.amount ?? (r.quantity ?? 0) * 38.5,
          }))
        : [],
    },
  }))
  svc.deletePayInputs.mockResolvedValue({ ok: true, data: { deleted_count: 0 } })
  svc.createSalaryPayType.mockImplementation(async (_ctx, input: { code: string }, options?: { dryRun?: boolean }) =>
    options?.dryRun
      ? { ok: true, dryRun: true, preview: { pay_type: { ...BON_PREVIEW, ...input } } }
      : { ok: true, created: true, data: { pay_type: { id: NEW_TYPE, code: input.code } } },
  )
})

describe('previewPayImport', () => {
  it('answers what still needs a choice, and asks no register while something does', async () => {
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const result = await previewPayImport(ctx(client), { text: CSV })
    if (!result.ok) throw new Error(result.code)
    expect(result.data.plan.blocking).toEqual([
      { reason: 'employee_unresolved', number: '107' },
      { reason: 'code_unresolved', code: '410' },
    ])
    expect(result.data.refusal).toBeNull()
    expect(svc.upsertPayInputs).not.toHaveBeenCalled()
    expect(svc.createSalaryPayType).not.toHaveBeenCalled()
  })

  it("asks every register's dry run once nothing blocks, pricing the rows on a new pay type on it as it will be created", async () => {
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const result = await previewPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    if (!result.ok) throw new Error(result.code)
    expect(result.data.plan.blocking).toEqual([])
    expect(svc.upsertWorkedDays).toHaveBeenCalledWith(client, expect.objectContaining({ employeeId: OMAR, dryRun: true }))
    expect(svc.upsertAbsenceRange).toHaveBeenCalledWith(client, expect.objectContaining({ absenceType: 'sick', dryRun: true }))
    expect(svc.createSalaryPayType).toHaveBeenCalledWith(
      expect.objectContaining({ supabase: client, companyId: COMPANY_ID }),
      { code: 'BON', name: 'Bonus', item_type: 'bonus', default_unit_price: null },
      { dryRun: true },
    )
    expect(svc.upsertPayInputs).toHaveBeenCalledWith(client, {
      companyId: COMPANY_ID,
      request: {
        source: 'csv',
        rows: [
          { employee_id: OMAR, pay_type_code: 'OB1', date: '2026-11-14', quantity: 5.5 },
          { employee_id: LINNEA, pay_type_code: 'BON', date: '2026-11-20', amount: 1500 },
        ],
        replace: { from: '2026-11-03', to: '2026-11-20' },
      },
      dryRun: true,
      newPayTypes: [BON_PREVIEW],
    })
    expect(result.data.amounts).toEqual({ [OMAR]: 211.75, [LINNEA]: 1500 })
  })

  it('answers a register\'s refusal as the preview\'s refusal', async () => {
    svc.upsertAbsenceRange.mockResolvedValue({ ok: false, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { salary_run_id: 'r' } })
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const result = await previewPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    if (!result.ok) throw new Error(result.code)
    expect(result.data.refusal).toEqual({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'r', employee_id: OMAR },
    })
  })

  it('answers the refusal of a row on a pay type still to be created', async () => {
    const refusal = {
      ok: false,
      code: 'PAY_INPUT_ROWS_REFUSED',
      details: { rows: [{ index: 1, field: 'pay_type_code', reason: 'pay_type_not_allowed', message: 'Timlön' }] },
    }
    svc.upsertPayInputs.mockResolvedValue(refusal)
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const result = await previewPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    if (!result.ok) throw new Error(result.code)
    expect(result.data.refusal).toEqual(refusal)
  })

  it("answers a new pay type's own refusal, and a code an earlier choice in the file creates, before any pay input is asked", async () => {
    svc.createSalaryPayType.mockResolvedValue({ ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code: 'BON', pay_type_id: OB1 } })
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const taken = await previewPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    if (!taken.ok) throw new Error(taken.code)
    expect(taken.data.refusal).toEqual({ ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code: 'BON', pay_type_id: OB1, pay_type_code: 'BON' } })

    svc.createSalaryPayType.mockResolvedValue({ ok: true, dryRun: true, preview: { pay_type: BON_PREVIEW } })
    const twice = await previewPayImport(ctx(client), {
      text: 'Anstnr;Datum;Kod;Antal;Belopp\n117;2026-11-20;410;;1500\n117;2026-11-20;411;;500\n',
      decisions: {
        codes: {
          '410': { create: { code: 'BON', name: 'Bonus', item_type: 'bonus' } },
          '411': { create: { code: 'bon', name: 'Bonus extra', item_type: 'bonus' } },
        },
      },
    })
    if (!twice.ok) throw new Error(twice.code)
    expect(twice.data.refusal).toEqual({ ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code: 'bon', pay_type_code: 'bon' } })
    expect(svc.upsertPayInputs).not.toHaveBeenCalled()
  })

  it("asks the removal's dry run when the file has no pay input, and answers its refusal", async () => {
    const refusal = { ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: ['in-1'] } }
    svc.deletePayInputs.mockResolvedValue(refusal)
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    // Hours only: the sender's earlier rows on these dates go.
    const result = await previewPayImport(ctx(client), { text: 'Anstnr;Datum;Kod;Antal\n117;2026-11-14;ARB;8\n' })
    if (!result.ok) throw new Error(result.code)
    expect(result.data.refusal).toEqual(refusal)
    expect(svc.deletePayInputs).toHaveBeenCalledWith(client, { companyId: COMPANY_ID, source: 'csv', from: '2026-11-14', to: '2026-11-14', dryRun: true })
    expect(svc.upsertPayInputs).not.toHaveBeenCalled()
  })

  it('refuses a file that would take more register calls than one import may, asking none of them', async () => {
    // Every other day sick: each day an absence range of its own.
    const days = Array.from({ length: 501 }, (_, i) => new Date(Date.UTC(2024, 0, 1 + 2 * i)).toISOString().slice(0, 10))
    const text = 'Anstnr;Datum;Kod;Antal\n' + days.map((d) => `117;${d};SJK;8`).join('\n') + '\n'
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    expect(await previewPayImport(ctx(client), { text })).toEqual({
      ok: false,
      code: 'PAY_IMPORT_TOO_MANY_ROWS',
      details: { register_calls: 501, max_register_calls: 500 },
    })
    expect(svc.upsertAbsenceRange).not.toHaveBeenCalled()
  })

  it('counts each new pay type as a register call, and asks none of them when the file takes too many', async () => {
    // One code per row, each made a pay type of its own.
    const codes = Array.from({ length: 501 }, (_, i) => `K${i}`)
    const text = 'Anstnr;Datum;Kod;Antal;Belopp\n' + codes.map((code) => `117;2026-11-14;${code};;100`).join('\n') + '\n'
    const decisions = { codes: Object.fromEntries(codes.map((code) => [code, { create: { code, name: code, item_type: 'bonus' } }])) }
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const expected = { ok: false, code: 'PAY_IMPORT_TOO_MANY_ROWS', details: { register_calls: 501, max_register_calls: 500 } }
    expect(await previewPayImport(ctx(client), { text, decisions })).toEqual(expected)
    expect(await commitPayImport(ctx(client), { text, decisions })).toEqual(expected)
    expect(svc.createSalaryPayType).not.toHaveBeenCalled()
  })

  it('refuses a file it cannot read', async () => {
    const { client } = fakeSupabase({})
    expect(await previewPayImport(ctx(client), { text: 'Konto;Belopp\n1930;1\n' })).toEqual({
      ok: false,
      code: 'PAY_IMPORT_FILE_UNREADABLE',
      details: { reason: 'unknown_format' },
    })
  })
})

describe('commitPayImport', () => {
  it('refuses while something needs a choice, and writes nothing', async () => {
    const { client, calls } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), { text: CSV })
    expect(result).toMatchObject({ ok: false, code: 'PAY_IMPORT_NEEDS_CHOICES' })
    expect(calls.filter((c) => c.op !== 'select')).toEqual([])
    expect(svc.upsertPayInputs).not.toHaveBeenCalled()
  })

  it('checks, keeps the choices, then writes the pay inputs, worked days and absence', async () => {
    const { client, calls } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    expect(result).toEqual({
      ok: true,
      data: {
        source: 'csv',
        window: { from: '2026-11-03', to: '2026-11-20' },
        pay_inputs: 2,
        pay_inputs_deleted: 2,
        worked_days: 1,
        absence_days: 1,
        pay_types_created: 1,
      },
    })
    expect(svc.createSalaryPayType).toHaveBeenCalledWith(expect.anything(), {
      code: 'BON',
      name: 'Bonus',
      item_type: 'bonus',
      default_unit_price: null,
    })
    // The code's mapping, kept for the sender's next file, and the number the file taught.
    expect(calls.filter((c) => c.op !== 'select')).toEqual([
      expect.objectContaining({
        table: 'salary_pay_code_maps',
        op: 'insert',
        values: { company_id: COMPANY_ID, source: 'csv', external_code: '410', pay_type_id: NEW_TYPE },
      }),
      expect.objectContaining({ table: 'employees', op: 'update', values: { employee_number: '107' } }),
    ])
    const written = svc.upsertPayInputs.mock.calls.find(([, args]) => !args.dryRun)![1]
    expect(written.request).toEqual({
      source: 'csv',
      rows: [
        { employee_id: OMAR, pay_type_code: 'OB1', date: '2026-11-14', quantity: 5.5 },
        { employee_id: LINNEA, pay_type_code: 'BON', date: '2026-11-20', amount: 1500 },
      ],
      replace: { from: '2026-11-03', to: '2026-11-20' },
    })
    // Every dry run came before the first write.
    const order = [
      ...svc.upsertWorkedDays.mock.invocationCallOrder.map((n, i) => [n, svc.upsertWorkedDays.mock.calls[i][1].dryRun ? 'dry' : 'write']),
      ...svc.upsertPayInputs.mock.invocationCallOrder.map((n, i) => [n, svc.upsertPayInputs.mock.calls[i][1].dryRun ? 'dry' : 'write']),
    ].sort((a, b) => Number(a[0]) - Number(b[0]))
    expect(order.map((o) => o[1])).toEqual(['dry', 'dry', 'write', 'write'])
  })

  it('updates a mapping the sender had, rather than adding a second', async () => {
    const { client, calls } = fakeSupabase({ employees: EMPLOYEES, salary_pay_code_maps: [{ id: 'map-1', external_code: '410', pay_type_id: null }] })
    // A saved "leave out" for 410 is overridden by the person's new choice.
    await commitPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    expect(calls.filter((c) => c.table === 'salary_pay_code_maps' && c.op !== 'select')).toEqual([
      expect.objectContaining({ op: 'update', values: { pay_type_id: NEW_TYPE }, filters: [['id', 'map-1'], ['company_id', COMPANY_ID]] }),
    ])
  })

  it('stops before any write when a dry run refuses', async () => {
    svc.upsertWorkedDays.mockResolvedValue({ ok: false, code: 'ABSENCE_HOURS_CONFLICT' })
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    expect(result).toEqual({ ok: false, code: 'ABSENCE_HOURS_CONFLICT', details: { employee_id: OMAR } })
    expect(svc.createSalaryPayType).not.toHaveBeenCalled()
    expect(svc.upsertPayInputs.mock.calls.every(([, args]) => args.dryRun)).toBe(true)
  })

  it('keeps no choice when a row on a pay type still to be created is refused: no pay type, mapping or employee number', async () => {
    const refusal = {
      ok: false,
      code: 'PAY_INPUT_ROWS_REFUSED',
      details: { rows: [{ index: 1, field: 'pay_type_code', reason: 'pay_type_not_allowed', message: 'Timlön' }] },
    }
    // As the register answers it: the row is refused on the pay type the dry run is told of.
    svc.upsertPayInputs.mockImplementation(async (_s, args) =>
      args.dryRun && args.newPayTypes?.length ? refusal : { ok: true, data: { count: args.request.rows.length, deleted_count: 0, rows: [] } },
    )
    const { client, calls } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    expect(result).toEqual(refusal)
    expect(svc.createSalaryPayType.mock.calls.every(([, , options]) => options?.dryRun)).toBe(true)
    expect(calls.filter((c) => c.op !== 'select')).toEqual([])
    expect(svc.upsertPayInputs.mock.calls.every(([, args]) => args.dryRun)).toBe(true)
  })

  it('keeps no choice when a later new pay type would be refused', async () => {
    svc.createSalaryPayType.mockImplementation(async (_ctx, input: { code: string }, options?: { dryRun?: boolean }) =>
      input.code === 'TRA'
        ? { ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code: 'TRA', pay_type_id: OB1 } }
        : options?.dryRun
          ? { ok: true, dryRun: true, preview: { pay_type: { ...BON_PREVIEW, ...input } } }
          : { ok: true, created: true, data: { pay_type: { id: NEW_TYPE, code: input.code } } },
    )
    const { client, calls } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), {
      text: 'Anstnr;Datum;Kod;Antal;Belopp\n117;2026-11-20;410;;1500\n117;2026-11-20;520;;300\n',
      decisions: {
        codes: {
          '410': { create: { code: 'BON', name: 'Bonus', item_type: 'bonus' } },
          '520': { create: { code: 'TRA', name: 'Traktamente', item_type: 'traktamente_taxfree' } },
        },
      },
    })
    expect(result).toEqual({ ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code: 'TRA', pay_type_id: OB1, pay_type_code: 'TRA' } })
    expect(svc.createSalaryPayType.mock.calls.every(([, , options]) => options?.dryRun)).toBe(true)
    expect(calls.filter((c) => c.op !== 'select')).toEqual([])
    expect(svc.upsertPayInputs).not.toHaveBeenCalled()
  })

  it('names what was written when a later register refuses', async () => {
    svc.upsertAbsenceRange.mockImplementation(async (_s, args) =>
      args.dryRun ? { ok: true, data: { count: 1, hours_per_day: 8, days: [] } } : { ok: false, code: 'ABSENCE_HOURS_CONFLICT' },
    )
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), { text: CSV, decisions: DECISIONS })
    expect(result).toMatchObject({
      ok: false,
      code: 'PAY_IMPORT_PARTLY_WRITTEN',
      details: { cause: 'ABSENCE_HOURS_CONFLICT', written: { pay_inputs: 2, worked_days: 1, absence_days: 0 } },
    })
  })

  it("stops before any write when the removal's dry run refuses", async () => {
    svc.deletePayInputs.mockImplementation(async (_s, args) =>
      args.dryRun ? { ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: ['in-1'] } } : { ok: true, data: { deleted_count: 1 } },
    )
    const { client, calls } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), { text: 'Anstnr;Datum;Kod;Antal\n117;2026-11-14;ARB;8\n' })
    expect(result).toEqual({ ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: ['in-1'] } })
    expect(svc.deletePayInputs.mock.calls.every(([, args]) => args.dryRun)).toBe(true)
    expect(svc.upsertWorkedDays.mock.calls.every(([, args]) => args.dryRun)).toBe(true)
    expect(calls.filter((c) => c.op !== 'select')).toEqual([])
  })

  it('removes the sender\'s earlier rows in the window when the file has none left', async () => {
    svc.deletePayInputs.mockResolvedValue({ ok: true, data: { deleted_count: 3 } })
    const { client } = fakeSupabase({ employees: EMPLOYEES })
    const result = await commitPayImport(ctx(client), { text: 'Anstnr;Datum;Kod;Antal\n117;2026-11-14;ARB;8\n' })
    expect(svc.deletePayInputs).toHaveBeenCalledWith(client, { companyId: COMPANY_ID, source: 'csv', from: '2026-11-14', to: '2026-11-14' })
    expect(result).toMatchObject({ ok: true, data: { pay_inputs: 0, pay_inputs_deleted: 3, worked_days: 1 } })
  })
})
