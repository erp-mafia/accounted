import type { SupabaseClient } from '@supabase/supabase-js'

/** Employee ids per read: well under PostgREST's row cap and a URL's length. */
const NAME_BATCH = 200

/**
 * Each row with its employee's name ("First Last"), for the employer's lists
 * of what employees reported through their own login (absence and worked
 * hours). Reads the company's employees in batches of ids, on the member's
 * session; a name that cannot be found is empty.
 */
export async function withEmployeeNames<T extends { employee_id: string }>(
  supabase: SupabaseClient,
  companyId: string,
  rows: T[],
): Promise<{ ok: true; data: Array<T & { employee_name: string }> } | { ok: false; code: 'INTERNAL_ERROR' }> {
  if (rows.length === 0) return { ok: true, data: [] }
  const ids = [...new Set(rows.map((r) => r.employee_id))]
  const names = new Map<string, string>()
  for (let i = 0; i < ids.length; i += NAME_BATCH) {
    const { data: employees, error } = await supabase
      .from('employees')
      .select('id, first_name, last_name')
      .eq('company_id', companyId)
      .in('id', ids.slice(i, i + NAME_BATCH))
    if (error) return { ok: false, code: 'INTERNAL_ERROR' }
    for (const e of (employees ?? []) as Array<{ id: string; first_name: string; last_name: string }>) {
      names.set(e.id, `${e.first_name} ${e.last_name}`.trim())
    }
  }
  return { ok: true, data: rows.map((r) => ({ ...r, employee_name: names.get(r.employee_id) ?? '' })) }
}
