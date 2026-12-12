/**
 * The saved code mappings (salary_pay_code_maps) as Inställningar › Löner
 * shows them: each sender's codes and the pay type each means, or "leave
 * out". A mapping is made by the import (import.ts) the first time a code
 * arrives; here it is changed or removed. A removed mapping is asked again
 * the next time the code arrives.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export interface PayCodeMap {
  id: string
  source: string
  external_code: string
  /** null: the code's rows are left out. */
  pay_type_id: string | null
  pay_type_code: string | null
  pay_type_name: string | null
  updated_at: string
}

type Result<T> = { ok: true; data: T } | { ok: false; code: string; details?: Record<string, unknown> }

export async function listPayCodeMaps(supabase: SupabaseClient, companyId: string): Promise<Result<PayCodeMap[]>> {
  const { data, error } = await supabase
    .from('salary_pay_code_maps')
    .select('id, source, external_code, pay_type_id, updated_at, salary_pay_types(code, name)')
    .eq('company_id', companyId)
    .order('source', { ascending: true })
    .order('external_code', { ascending: true })
  if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  return {
    ok: true,
    data: (data ?? []).map((row) => {
      const r = row as unknown as {
        id: string
        source: string
        external_code: string
        pay_type_id: string | null
        updated_at: string
        salary_pay_types: { code: string; name: string } | null
      }
      return {
        id: r.id,
        source: r.source,
        external_code: r.external_code,
        pay_type_id: r.pay_type_id,
        pay_type_code: r.salary_pay_types?.code ?? null,
        pay_type_name: r.salary_pay_types?.name ?? null,
        updated_at: r.updated_at,
      }
    }),
  }
}

/** Point a mapping at another pay type, or at none (leave the code's rows out). */
export async function updatePayCodeMap(
  supabase: SupabaseClient,
  args: { companyId: string; id: string; payTypeId: string | null },
): Promise<Result<{ id: string }>> {
  if (args.payTypeId) {
    const { data: payType, error } = await supabase
      .from('salary_pay_types')
      .select('id, is_active')
      .eq('id', args.payTypeId)
      .eq('company_id', args.companyId)
      .maybeSingle()
    if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
    if (!payType) return { ok: false, code: 'PAY_TYPE_NOT_FOUND' }
    if (!(payType as { is_active: boolean }).is_active) return { ok: false, code: 'PAY_TYPE_INACTIVE' }
  }
  const { data, error } = await supabase
    .from('salary_pay_code_maps')
    .update({ pay_type_id: args.payTypeId })
    .eq('id', args.id)
    .eq('company_id', args.companyId)
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  if (!data) return { ok: false, code: 'PAY_CODE_MAP_NOT_FOUND' }
  return { ok: true, data: { id: (data as { id: string }).id } }
}

export async function deletePayCodeMap(
  supabase: SupabaseClient,
  args: { companyId: string; id: string },
): Promise<Result<{ id: string }>> {
  const { data, error } = await supabase
    .from('salary_pay_code_maps')
    .delete()
    .eq('id', args.id)
    .eq('company_id', args.companyId)
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  if (!data) return { ok: false, code: 'PAY_CODE_MAP_NOT_FOUND' }
  return { ok: true, data: { id: (data as { id: string }).id } }
}
