import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from '@/lib/salary/invalidate-calculation'

// The step every input write takes has its own suite (invalidate-calculation.test.ts).
vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))
import {
  applyPayTypeToLine,
  createSalaryPayType,
  listSalaryPayTypes,
  resolvePayTypeReference,
  updateSalaryPayType,
  type PayTypeLineFields,
  type SalaryPayTypeRow,
} from '../pay-types'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PAY_TYPE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger

const STORED: SalaryPayTypeRow = {
  id: PAY_TYPE_ID,
  company_id: COMPANY_ID,
  code: 'OB1',
  name: 'OB kväll',
  item_type: 'ob_weekday_evening',
  account_number: '7212',
  default_unit_price: 38.5,
  is_active: true,
  employee_reportable: false,
  created_at: '2026-12-09T08:00:00Z',
  updated_at: '2026-12-09T08:00:00Z',
}

function ctxWith(tables: Parameters<typeof createTableMockSupabase>[0]) {
  const mock = createTableMockSupabase(tables)
  return { mock, ctx: { supabase: mock.supabase as never, companyId: COMPANY_ID, log } }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listSalaryPayTypes', () => {
  it('lists active pay types by default, prices as numbers', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: { data: [{ ...STORED, default_unit_price: '38.50' }] } })
    const outcome = await listSalaryPayTypes(ctx)
    expect(outcome.ok && !outcome.dryRun && outcome.data.pay_types[0].default_unit_price).toBe(38.5)
    const eqs = mock.findCalls('salary_pay_types', 'eq')
    expect(eqs).toContainEqual(['company_id', COMPANY_ID])
    expect(eqs).toContainEqual(['is_active', true])
  })

  it('includes switched-off pay types on request', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: { data: [{ ...STORED, is_active: false }] } })
    const outcome = await listSalaryPayTypes(ctx, { includeInactive: true })
    expect(outcome.ok).toBe(true)
    expect(mock.findCalls('salary_pay_types', 'eq')).not.toContainEqual(['is_active', true])
  })
})

describe('createSalaryPayType', () => {
  const input = { code: 'OB1', name: 'OB kväll', item_type: 'ob_weekday_evening' as const, account_number: '7212', default_unit_price: 38.505 }

  it('creates a pay type with its price at whole öre', async () => {
    const { mock, ctx } = ctxWith({
      chart_of_accounts: { data: { is_active: true } },
      salary_pay_types: [{ data: null }, { data: STORED }],
    })
    const outcome = await createSalaryPayType(ctx, input)
    expect(outcome.ok && !outcome.dryRun && outcome.data.pay_type.id).toBe(PAY_TYPE_ID)
    expect(mock.findCall('salary_pay_types', 'insert')?.[0]).toMatchObject({
      company_id: COMPANY_ID,
      code: 'OB1',
      item_type: 'ob_weekday_evening',
      account_number: '7212',
      default_unit_price: 38.51,
      is_active: true,
    })
  })

  it('answers the would-be row on a dry run and writes nothing', async () => {
    const { mock, ctx } = ctxWith({
      chart_of_accounts: { data: { is_active: true } },
      salary_pay_types: { data: null },
    })
    const outcome = await createSalaryPayType(ctx, input, { dryRun: true })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (outcome.ok && outcome.dryRun) expect(outcome.preview.pay_type).toMatchObject({ id: null, code: 'OB1' })
    expect(mock.findCall('salary_pay_types', 'insert')).toBeUndefined()
  })

  it('refuses a code the company has in another case (409)', async () => {
    const { mock, ctx } = ctxWith({
      chart_of_accounts: { data: { is_active: true } },
      salary_pay_types: { data: STORED },
    })
    const outcome = await createSalaryPayType(ctx, { ...input, code: 'ob1' })
    expect(outcome).toMatchObject({ ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { pay_type_id: PAY_TYPE_ID } })
    // Matched without regard to case, with LIKE wildcards escaped.
    expect(mock.findCall('salary_pay_types', 'ilike')).toEqual(['code', 'ob1'])
  })

  it('escapes LIKE wildcards in a code', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: [{ data: null }, { data: { ...STORED, code: 'OB_1' } }] })
    await createSalaryPayType(ctx, { code: 'OB_1', name: 'OB', item_type: 'other' })
    expect(mock.findCall('salary_pay_types', 'ilike')).toEqual(['code', 'OB\\_1'])
  })

  it('answers a concurrent create of the same code as taken', async () => {
    const { ctx } = ctxWith({ salary_pay_types: [{ data: null }, { data: null, error: { code: '23505', message: 'duplicate' } }] })
    const outcome = await createSalaryPayType(ctx, { code: 'OB1', name: 'OB', item_type: 'other' })
    expect(outcome).toMatchObject({ ok: false, code: 'PAY_TYPE_CODE_TAKEN' })
  })

  it('refuses an account the run books itself (2710-2739)', async () => {
    const { mock, ctx } = ctxWith({})
    const outcome = await createSalaryPayType(ctx, { ...input, account_number: '2710' })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'account_number' } })
    expect(mock.findCall('chart_of_accounts', 'select')).toBeUndefined()
  })

  it('refuses an account that is not active in the chart', async () => {
    const { ctx } = ctxWith({ chart_of_accounts: { data: { is_active: false } } })
    const outcome = await createSalaryPayType(ctx, input)
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'account_number' } })
    if (!outcome.ok) expect(outcome.messageSv).toMatch(/aktivt konto i kontoplanen/)
  })

  it('refuses an account missing from the chart', async () => {
    const { ctx } = ctxWith({ chart_of_accounts: { data: null } })
    const outcome = await createSalaryPayType(ctx, input)
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('needs no chart read without an account', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: [{ data: null }, { data: { ...STORED, account_number: null } }] })
    const outcome = await createSalaryPayType(ctx, { code: 'OB1', name: 'OB kväll', item_type: 'other' })
    expect(outcome.ok).toBe(true)
    expect(mock.findCall('chart_of_accounts', 'select')).toBeUndefined()
    expect(mock.findCall('salary_pay_types', 'insert')?.[0]).toMatchObject({ account_number: null, default_unit_price: null })
  })
})

describe('a pay type employees may report', () => {
  const RESTID: SalaryPayTypeRow = { ...STORED, code: 'RESTID', name: 'Restid', item_type: 'other', account_number: null, default_unit_price: 150 }

  it('is created on the line type Övrigt with a price', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: [{ data: null }, { data: { ...RESTID, employee_reportable: true } }] })
    const outcome = await createSalaryPayType(ctx, { code: 'RESTID', name: 'Restid', item_type: 'other', default_unit_price: 150, employee_reportable: true })
    expect(outcome.ok).toBe(true)
    expect(mock.findCall('salary_pay_types', 'insert')?.[0]).toMatchObject({ employee_reportable: true, item_type: 'other' })
  })

  it('is closed to employees unless asked', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: [{ data: null }, { data: RESTID }] })
    await createSalaryPayType(ctx, { code: 'RESTID', name: 'Restid', item_type: 'other', default_unit_price: 150 })
    expect(mock.findCall('salary_pay_types', 'insert')?.[0]).toMatchObject({ employee_reportable: false })
  })

  it('refuses another line type (milersättning goes in the körjournal) and a missing or zero price, writing nothing', async () => {
    for (const [input, field] of [
      [{ item_type: 'mileage_taxfree' as const, default_unit_price: 25 }, 'employee_reportable'],
      [{ item_type: 'overtime_50' as const, default_unit_price: 300 }, 'employee_reportable'],
      [{ item_type: 'other' as const }, 'default_unit_price'],
      [{ item_type: 'other' as const, default_unit_price: 0 }, 'default_unit_price'],
    ] as const) {
      const { mock, ctx } = ctxWith({ salary_pay_types: { data: null } })
      const outcome = await createSalaryPayType(ctx, { code: 'X', name: 'X', employee_reportable: true, ...input })
      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field } })
      expect(mock.findCall('salary_pay_types', 'insert')).toBeUndefined()
    }
  })

  it('opens a stored pay type of the line type Övrigt with a price', async () => {
    const { mock, ctx } = ctxWith({
      salary_pay_types: [{ data: RESTID }, { data: { ...RESTID, employee_reportable: true } }],
    })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, { employee_reportable: true })
    expect(outcome.ok).toBe(true)
    expect(mock.findCall('salary_pay_types', 'update')?.[0]).toEqual({ employee_reportable: true })
  })

  it('refuses opening an OB pay type, or clearing the price of an open one', async () => {
    const ob = ctxWith({ salary_pay_types: { data: STORED } })
    expect(await updateSalaryPayType(ob.ctx, PAY_TYPE_ID, { employee_reportable: true })).toMatchObject({
      ok: false,
      details: { field: 'employee_reportable' },
    })
    expect(ob.mock.findCall('salary_pay_types', 'update')).toBeUndefined()

    const open = ctxWith({ salary_pay_types: { data: { ...RESTID, employee_reportable: true } } })
    expect(await updateSalaryPayType(open.ctx, PAY_TYPE_ID, { default_unit_price: null })).toMatchObject({
      ok: false,
      details: { field: 'default_unit_price' },
    })
    expect(open.mock.findCall('salary_pay_types', 'update')).toBeUndefined()
  })
})

describe('updateSalaryPayType', () => {
  it('answers 404 for a pay type of no row in the company', async () => {
    const { ctx } = ctxWith({ salary_pay_types: { data: null } })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, { name: 'Ny' })
    expect(outcome).toMatchObject({ ok: false, code: 'PAY_TYPE_NOT_FOUND' })
  })

  it('renames and switches off, never the code', async () => {
    const { mock, ctx } = ctxWith({
      salary_pay_types: [{ data: STORED }, { data: { ...STORED, name: 'OB kväll Handels', is_active: false } }],
    })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, { name: ' OB kväll Handels ', is_active: false })
    expect(outcome.ok).toBe(true)
    expect(mock.findCall('salary_pay_types', 'update')?.[0]).toEqual({ name: 'OB kväll Handels', is_active: false })
  })

  it('refuses a new line type once a payslip line uses the pay type', async () => {
    const { mock, ctx } = ctxWith({
      salary_pay_types: { data: STORED },
      salary_line_items: { data: [{ id: 'line-1' }] },
    })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, { item_type: 'other' })
    expect(outcome).toMatchObject({ ok: false, code: 'PAY_TYPE_IN_USE' })
    expect(mock.findCall('salary_pay_types', 'update')).toBeUndefined()
  })

  it('changes the line type while no line uses it', async () => {
    const { mock, ctx } = ctxWith({
      salary_pay_types: [{ data: STORED }, { data: { ...STORED, item_type: 'other' } }],
      salary_line_items: { data: [] },
    })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, { item_type: 'other' })
    expect(outcome.ok).toBe(true)
    expect(mock.findCall('salary_pay_types', 'update')?.[0]).toEqual({ item_type: 'other' })
  })

  it('answers the merged row on a dry run and writes nothing', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: { data: STORED }, chart_of_accounts: { data: { is_active: true } } })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, { account_number: '7010' }, { dryRun: true })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (outcome.ok && outcome.dryRun) expect(outcome.preview.pay_type).toMatchObject({ code: 'OB1', account_number: '7010' })
    expect(mock.findCall('salary_pay_types', 'update')).toBeUndefined()
  })

  it.each([
    ['the price', { default_unit_price: 42 }, { ...STORED, default_unit_price: 42 }],
    ['the line type', { item_type: 'other' }, { ...STORED, item_type: 'other' }],
    ['the name', { name: 'OB kväll Handels' }, { ...STORED, name: 'OB kväll Handels' }],
    ['the account', { account_number: null }, { ...STORED, account_number: null }],
  ] as const)('clears every run before approval, before the write and again after it, when %s changes', async (_what, patch, after) => {
    const { mock, ctx } = ctxWith({ salary_pay_types: [{ data: STORED }, { data: after }], salary_line_items: { data: [] } })
    // Where each clear falls against the write: the first before it, the second after it.
    const written = () => mock.findCall('salary_pay_types', 'update') !== undefined
    let writtenAtFirstClear: boolean | null = null
    let writtenAtSecondClear: boolean | null = null
    vi.mocked(invalidateRunCalculation).mockImplementationOnce(async () => {
      writtenAtFirstClear = written()
      return null
    })
    vi.mocked(invalidateRunCalculationAgain).mockImplementationOnce(async () => {
      writtenAtSecondClear = written()
    })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, patch)
    expect(outcome.ok).toBe(true)
    expect(invalidateRunCalculation).toHaveBeenCalledWith(ctx.supabase, COMPANY_ID, { everyRun: true })
    expect(invalidateRunCalculationAgain).toHaveBeenCalledWith(ctx.supabase, COMPANY_ID, { everyRun: true })
    expect(writtenAtFirstClear).toBe(false)
    expect(writtenAtSecondClear).toBe(true)
  })

  it('clears nothing when the form sends every field unchanged', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: [{ data: STORED }, { data: STORED }], chart_of_accounts: { data: { is_active: true } } })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, {
      name: STORED.name,
      item_type: STORED.item_type as never,
      account_number: STORED.account_number,
      default_unit_price: STORED.default_unit_price,
    })
    expect(outcome.ok).toBe(true)
    expect(mock.findCall('salary_pay_types', 'update')).toBeDefined()
    expect(invalidateRunCalculation).not.toHaveBeenCalled()
    expect(invalidateRunCalculationAgain).not.toHaveBeenCalled()
  })

  it('writes nothing when the clear before the write fails', async () => {
    vi.mocked(invalidateRunCalculation).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'down' } })
    const { mock, ctx } = ctxWith({ salary_pay_types: { data: STORED } })
    const outcome = await updateSalaryPayType(ctx, PAY_TYPE_ID, { default_unit_price: 42 })
    expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(mock.findCall('salary_pay_types', 'update')).toBeUndefined()
  })

  it('clears nothing when only switched off, on a dry run, or with nothing to change', async () => {
    const off = ctxWith({ salary_pay_types: [{ data: STORED }, { data: { ...STORED, is_active: false } }] })
    await updateSalaryPayType(off.ctx, PAY_TYPE_ID, { is_active: false })
    const dry = ctxWith({ salary_pay_types: { data: STORED } })
    await updateSalaryPayType(dry.ctx, PAY_TYPE_ID, { default_unit_price: 42 }, { dryRun: true })
    const same = ctxWith({ salary_pay_types: { data: STORED } })
    await updateSalaryPayType(same.ctx, PAY_TYPE_ID, {})
    expect(invalidateRunCalculation).not.toHaveBeenCalled()
    expect(invalidateRunCalculationAgain).not.toHaveBeenCalled()
  })

  it('clears the account with null, with no chart read', async () => {
    const { mock, ctx } = ctxWith({
      salary_pay_types: [{ data: STORED }, { data: { ...STORED, account_number: null } }],
    })
    await updateSalaryPayType(ctx, PAY_TYPE_ID, { account_number: null })
    expect(mock.findCall('salary_pay_types', 'update')?.[0]).toEqual({ account_number: null })
    expect(mock.findCall('chart_of_accounts', 'select')).toBeUndefined()
  })
})

describe('resolvePayTypeReference', () => {
  it('names no pay type without a reference, with no read', async () => {
    const { mock, ctx } = ctxWith({})
    const result = await resolvePayTypeReference(ctx.supabase, COMPANY_ID, {})
    expect(result).toEqual({ ok: true, data: null })
    expect(mock.calls).toHaveLength(0)
  })

  it('refuses both an id and a code', async () => {
    const { ctx } = ctxWith({})
    const result = await resolvePayTypeReference(ctx.supabase, COMPANY_ID, { pay_type_id: PAY_TYPE_ID, pay_type_code: 'OB1' })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('answers PAY_TYPE_UNKNOWN for a code the company does not have', async () => {
    const { ctx } = ctxWith({ salary_pay_types: { data: null } })
    const result = await resolvePayTypeReference(ctx.supabase, COMPANY_ID, { pay_type_code: 'X9' })
    expect(result).toMatchObject({ ok: false, code: 'PAY_TYPE_UNKNOWN', details: { pay_type_code: 'X9' } })
  })

  it('answers PAY_TYPE_INACTIVE for a switched-off pay type', async () => {
    const { ctx } = ctxWith({ salary_pay_types: { data: { ...STORED, is_active: false } } })
    const result = await resolvePayTypeReference(ctx.supabase, COMPANY_ID, { pay_type_id: PAY_TYPE_ID })
    expect(result).toMatchObject({ ok: false, code: 'PAY_TYPE_INACTIVE' })
  })

  it('finds an active pay type by code within the company', async () => {
    const { mock, ctx } = ctxWith({ salary_pay_types: { data: STORED } })
    const result = await resolvePayTypeReference(ctx.supabase, COMPANY_ID, { pay_type_code: ' ob1 ' })
    expect(result).toMatchObject({ ok: true, data: { id: PAY_TYPE_ID } })
    expect(mock.findCall('salary_pay_types', 'eq')).toEqual(['company_id', COMPANY_ID])
  })
})

/** A line as the commands send it: the pay type fields and the amount fields beside them. */
type SentLine = PayTypeLineFields & { quantity?: number; amount?: number }

describe('applyPayTypeToLine', () => {
  it('gives the type and fills name, account and price', () => {
    const result = applyPayTypeToLine<SentLine>({ quantity: 4, amount: 154 }, STORED)
    expect(result).toEqual({
      ok: true,
      data: {
        quantity: 4,
        amount: 154,
        item_type: 'ob_weekday_evening',
        description: 'OB kväll',
        account_number: '7212',
        unit_price: 38.5,
        pay_type_id: PAY_TYPE_ID,
      },
    })
  })

  it('keeps what the line gives itself', () => {
    const result = applyPayTypeToLine(
      { item_type: 'ob_weekday_evening', description: 'OB 3 dec', account_number: null, unit_price: 40, amount: 160 },
      STORED,
    )
    expect(result).toMatchObject({ ok: true, data: { description: 'OB 3 dec', account_number: null, unit_price: 40 } })
  })

  it('fills no account or price the pay type has none of', () => {
    const result = applyPayTypeToLine<SentLine>({ amount: 100 }, { ...STORED, account_number: null, default_unit_price: null })
    expect(result.ok && 'account_number' in result.data).toBe(false)
    expect(result.ok && 'unit_price' in result.data).toBe(false)
  })

  it('refuses a line that names another type', () => {
    const result = applyPayTypeToLine({ item_type: 'bonus', amount: 100 }, STORED)
    expect(result).toMatchObject({
      ok: false,
      code: 'PAY_TYPE_ITEM_TYPE_MISMATCH',
      details: { pay_type_item_type: 'ob_weekday_evening', item_type: 'bonus' },
    })
  })
})
