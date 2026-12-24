/**
 * The INK2 inputs service against a queued Supabase mock: the period is the
 * company's, the company files INK2, each entry is one a user may enter, the
 * pairs hold on the result, and the write is a patch that is conditional on
 * the row it read (no stale copy overwrites a write that landed in between).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { patchInk2DeclarationInputs } from '../inputs-service'

const PERIOD = { id: 'period-1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: true }
const { supabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
const ctx = { supabase, companyId: 'company-1', userId: 'user-1', log } as unknown as OperationContext

function periodAndForm(entityType = 'aktiebolag') {
  enqueue({ data: PERIOD }) // fiscal_periods
  enqueue({ data: { entity_type: entityType } }) // companies
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('patchInk2DeclarationInputs', () => {
  it("refuses a period that is not the company's", async () => {
    enqueue({ data: null })
    expect(await patchInk2DeclarationInputs(ctx, 'period-x', { field_values: { '8040': true } })).toMatchObject({
      ok: false,
      code: 'FISCAL_PERIOD_NOT_FOUND',
    })
  })

  it('refuses a company that does not file INK2', async () => {
    periodAndForm('enskild_firma')
    expect(await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8040': true } })).toMatchObject({
      ok: false,
      code: 'TAX_DECL_INK2_WRONG_LEGAL_FORM',
    })
  })

  it('refuses a code a user may not enter before reading or writing the inputs', async () => {
    periodAndForm()
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '7650': 100 } })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', messageSv: 'Fältkod 7650 fylls inte i här.' })
    expect(findCall('ink2_declaration_inputs', 'select')).toBeUndefined()
  })

  it('refuses a result with both boxes of a pair, the saved one included', async () => {
    periodAndForm()
    enqueue({ data: { field_values: { '8041': true }, updated_at: 't1' } })
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8040': true } })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', messageSv: 'Fältkod 8040 och 8041 kan inte båda vara ikryssade.' })
    expect(findCall('ink2_declaration_inputs', 'update')).toBeUndefined()
  })

  it("creates the row in the caller's name when nothing is saved", async () => {
    periodAndForm()
    enqueue({ data: null }) // read: no row
    enqueue({ data: { field_values: { '8040': true } } }) // insert
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8040': true, '8041': null } })
    expect(outcome).toEqual({ ok: true, data: { fieldValues: { '8040': true }, confirmedAgainst: {}, shareSales: {} } })
    expect(findCall('ink2_declaration_inputs', 'insert')?.[0]).toEqual({
      company_id: 'company-1',
      fiscal_period_id: PERIOD.id,
      field_values: { '8040': true },
      confirmed_against: {},
      updated_by: 'user-1',
    })
  })

  it('keeps the codes it was not given and writes only over the row it read', async () => {
    periodAndForm()
    // 9999 stands for a code a newer version wrote: kept in the row, not returned.
    enqueue({ data: { field_values: { '8041': true, '8045': true, '9999': 7 }, updated_at: 't1' } })
    enqueue({ data: [{ field_values: { '8040': true, '8045': true, '9999': 7 } }] })
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8040': true, '8041': null } })
    expect(outcome).toEqual({ ok: true, data: { fieldValues: { '8040': true, '8045': true }, confirmedAgainst: {}, shareSales: {} } })
    expect(findCall('ink2_declaration_inputs', 'update')?.[0]).toEqual({
      field_values: { '8045': true, '9999': 7, '8040': true },
      confirmed_against: {},
      updated_by: 'user-1',
    })
    expect(findCalls('ink2_declaration_inputs', 'eq')).toContainEqual(['updated_at', 't1'])
  })

  it('reads again and reapplies the patch when another write landed in between', async () => {
    periodAndForm()
    enqueue({ data: { field_values: { '8041': true }, updated_at: 't1' } })
    enqueue({ data: [] }) // the row changed since t1
    enqueue({ data: { field_values: { '8040': true }, updated_at: 't2' } })
    enqueue({ data: [{ field_values: { '8040': true, '8045': true } }] })
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8045': true } })
    expect(outcome).toEqual({ ok: true, data: { fieldValues: { '8040': true, '8045': true }, confirmedAgainst: {}, shareSales: {} } })
    expect(findCalls('ink2_declaration_inputs', 'update')[1]?.[0]).toEqual({
      field_values: { '8040': true, '8045': true },
      confirmed_against: {},
      updated_by: 'user-1',
    })
  })

  it('reads the row another write created first instead of failing on the duplicate', async () => {
    periodAndForm()
    enqueue({ data: null })
    enqueue({ error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    enqueue({ data: { field_values: { '8045': true }, updated_at: 't1' } })
    enqueue({ data: [{ field_values: { '8045': true, '8040': true } }] })
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8040': true } })
    expect(outcome).toEqual({ ok: true, data: { fieldValues: { '8045': true, '8040': true }, confirmedAgainst: {}, shareSales: {} } })
  })

  it('answers CONFLICT when other writes keep landing', async () => {
    periodAndForm()
    for (let attempt = 0; attempt < 3; attempt++) {
      enqueue({ data: { field_values: {}, updated_at: `t${attempt}` } })
      enqueue({ data: [] })
    }
    expect(await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8040': true } })).toMatchObject({
      ok: false,
      code: 'CONFLICT',
    })
  })

  it('saves answers per share sale under the lower-case verifikat id, keeping the saved answers and codes', async () => {
    periodAndForm()
    enqueue({
      data: { field_values: { '8041': true }, share_sales: { 'aa000000-0000-4000-8000-000000000001': 'naringsbetingad' }, updated_at: 't1' },
    })
    enqueue({
      data: [
        {
          field_values: { '8041': true },
          share_sales: {
            'aa000000-0000-4000-8000-000000000001': 'naringsbetingad',
            'bb000000-0000-4000-8000-00000000000b': 'kapitalplacering',
          },
        },
      ],
    })
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, {
      share_sales: { 'BB000000-0000-4000-8000-00000000000B': 'kapitalplacering' },
    })
    expect(outcome).toEqual({
      ok: true,
      data: {
        fieldValues: { '8041': true },
        confirmedAgainst: {},
        shareSales: {
          'aa000000-0000-4000-8000-000000000001': 'naringsbetingad',
          'bb000000-0000-4000-8000-00000000000b': 'kapitalplacering',
        },
      },
    })
    expect(findCall('ink2_declaration_inputs', 'update')?.[0]).toEqual({
      field_values: { '8041': true },
      confirmed_against: {},
      share_sales: {
        'aa000000-0000-4000-8000-000000000001': 'naringsbetingad',
        'bb000000-0000-4000-8000-00000000000b': 'kapitalplacering',
      },
      updated_by: 'user-1',
    })
  })

  it('stores the basis of an amount it confirms, and drops it for a code set or cleared without one', async () => {
    const saved = { field_values: { '7658': 30_000, '7757': 0, '8022': 12_000 }, confirmed_against: { '7658': '30000/0/0', '7757': '30000/0/0' } }
    /** The bases the row holds after `body`, for the codes the patch does and does not name. */
    async function against(body: Parameters<typeof patchInk2DeclarationInputs>[2]) {
      reset()
      periodAndForm()
      enqueue({ data: { ...saved, share_sales: {}, updated_at: 't1' } })
      enqueue({ data: [saved] })
      expect((await patchInk2DeclarationInputs(ctx, PERIOD.id, body)).ok).toBe(true)
      return (findCall('ink2_declaration_inputs', 'update')?.[0] as { confirmed_against: unknown }).confirmed_against
    }
    expect(await against({ field_values: { '7658': 70_000 }, confirmed_against: { '7658': '80000/0/0' } })).toEqual({ '7658': '80000/0/0', '7757': '30000/0/0' })
    expect(await against({ field_values: { '7658': 70_000 } })).toEqual({ '7757': '30000/0/0' })
    expect(await against({ field_values: { '7658': null, '7757': null } })).toEqual({})
    expect(await against({ field_values: { '8022': 15_000 } })).toEqual(saved.confirmed_against)
    expect(await against({ share_sales: { 'aa000000-0000-4000-8000-000000000001': 'annat' } })).toEqual(saved.confirmed_against)
  })

  it('answers CONFLICT for an amount with its basis before the confirmed_against column is migrated, and saves the answers without it', async () => {
    const missing = { data: null, error: { code: '42703', message: 'column ink2_declaration_inputs.confirmed_against does not exist' } }
    periodAndForm()
    enqueue(missing)
    enqueue({ data: { field_values: {}, share_sales: {}, updated_at: 't1' } })
    expect(
      await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '7658': 45_000 }, confirmed_against: { '7658': '50000/0/0' } }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(findCall('ink2_declaration_inputs', 'update')).toBeUndefined()

    reset()
    periodAndForm()
    enqueue(missing)
    enqueue({ data: { field_values: {}, share_sales: {}, updated_at: 't1' } })
    enqueue({ data: [{ field_values: {}, share_sales: { 'aa000000-0000-4000-8000-000000000001': 'kapitalplacering' } }] })
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { share_sales: { 'aa000000-0000-4000-8000-000000000001': 'kapitalplacering' } })
    expect(outcome.ok).toBe(true)
    expect(findCall('ink2_declaration_inputs', 'update')?.[0]).toEqual({
      field_values: {},
      share_sales: { 'aa000000-0000-4000-8000-000000000001': 'kapitalplacering' },
      updated_by: 'user-1',
    })
  })

  it('answers CONFLICT for a share sale answer before the share_sales column is migrated, and saves field codes without it', async () => {
    const missing = { data: null, error: { code: '42703', message: 'column ink2_declaration_inputs.share_sales does not exist' } }
    periodAndForm()
    enqueue(missing)
    enqueue(missing)
    enqueue({ data: { field_values: {}, updated_at: 't1' } })
    expect(
      await patchInk2DeclarationInputs(ctx, PERIOD.id, { share_sales: { 'aa000000-0000-4000-8000-000000000001': 'annat' } }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' })

    reset()
    periodAndForm()
    enqueue(missing)
    enqueue(missing)
    enqueue({ data: { field_values: {}, updated_at: 't1' } })
    enqueue({ data: [{ field_values: { '8040': true } }] })
    const outcome = await patchInk2DeclarationInputs(ctx, PERIOD.id, { field_values: { '8040': true } })
    expect(outcome).toEqual({ ok: true, data: { fieldValues: { '8040': true }, confirmedAgainst: {}, shareSales: {} } })
    expect(findCall('ink2_declaration_inputs', 'update')?.[0]).toEqual({ field_values: { '8040': true }, updated_by: 'user-1' })
  })
})
