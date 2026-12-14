/**
 * The read of the company's answer whether it applies förenklad
 * vinstmarginalbeskattning (company_settings.vat_vmb_forenklad, ML 2023:200
 * 20 kap. 14 §), through the stated-settings read every door shares
 * (./stated-setting-read.ts). How the answer counts: the momsdeklaration
 * carries a VMB excess into the next period only when it is true
 * (computeVatDeclaration, lib/reports/vat-declaration.ts, and
 * lib/reports/vat-vmb-forenklad.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { collectStatedSettings } from './stated-setting-read'

/**
 * The company's answer: true when it applies förenklad
 * vinstmarginalbeskattning, false when it does not, null when it has not
 * answered (and on a database without the column yet).
 */
export async function readVmbForenklad(supabase: SupabaseClient, companyId: string): Promise<boolean | null> {
  const answers = await collectStatedSettings('vat_vmb_forenklad', () =>
    fetchAllRows<Record<string, unknown>>(({ from, to }) =>
      supabase
        .from('company_settings')
        .select('company_id, vat_vmb_forenklad')
        .eq('company_id', companyId)
        .not('vat_vmb_forenklad', 'is', null)
        .order('company_id', { ascending: true })
        .range(from, to),
    ),
  )
  return answers.get(companyId) ?? null
}
