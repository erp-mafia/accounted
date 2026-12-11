import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext } from '@/lib/operations/types'
import type { NEDeclaration } from '@/lib/reports/ne-bilaga/types'
import { NE_SIDA2_RUTOR, type NeSida2Ruta } from '@/lib/reports/ne-bilaga/sida2-fields'
import { computeEfDeclarationPreview, type EfDeclarationPreviewInput } from './ef-declaration-preview'
import { loadNeDeclarationInputs, type NeDeclarationInputs } from './declaration-inputs'
import type { EfNeRutor } from './types'

/**
 * The NE-bilaga sida 2 figures after R29 that go into the SRU file: those the
 * owner confirmed in the year-end step (ne_declaration_inputs.confirmedSida2)
 * and that still equal what the preview gives today. A figure that moved
 * since (other inputs, or the books) is left out and named in a warning, so
 * the file never carries a figure nobody saw. Pure: the caller passes the
 * preview's rutor.
 */
export function confirmedSida2Fields(
  confirmed: NonNullable<NeDeclarationInputs['confirmedSida2']>,
  rutor: Pick<EfNeRutor, NeSida2Ruta>,
): { fields: Array<{ ruta: NeSida2Ruta; amount: number }>; moved: Array<{ ruta: NeSida2Ruta; confirmed: number; now: number }> } {
  const fields: Array<{ ruta: NeSida2Ruta; amount: number }> = []
  const moved: Array<{ ruta: NeSida2Ruta; confirmed: number; now: number }> = []
  for (const ruta of NE_SIDA2_RUTOR) {
    const amount = confirmed[ruta]
    if (amount === undefined) continue
    if (amount === rutor[ruta]) fields.push({ ruta, amount })
    else moved.push({ ruta, confirmed: amount, now: rutor[ruta] })
  }
  return { fields, moved }
}

/**
 * The declaration with the confirmed sida 2 figures that still hold
 * (sida2Confirmed), and a warning for each that moved. Every NE door builds
 * through here: the dashboard download, and the v1 and MCP doors through
 * neSida2Step. Without this year's saved inputs or any confirmation, the
 * declaration is returned as it is.
 */
export async function withConfirmedNeSida2(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  declaration: NEDeclaration,
): Promise<NEDeclaration> {
  const loaded = await loadNeDeclarationInputs(supabase, companyId, fiscalPeriodId)
  const confirmed = loaded.source === 'saved' ? loaded.inputs.confirmedSida2 : undefined
  if (!confirmed || Object.keys(confirmed).length === 0) return declaration
  const preview = await computeEfDeclarationPreview(supabase, companyId, fiscalPeriodId, {
    ...(loaded.inputs as EfDeclarationPreviewInput),
    entityType: 'enskild_firma',
  })
  const { fields, moved } = confirmedSida2Fields(confirmed, preview.rutor)
  return {
    ...declaration,
    sida2Confirmed: fields,
    warnings: [
      ...declaration.warnings,
      ...moved.map(
        (field) =>
          `NE-bilaga ${field.ruta} bekräftades med ${field.confirmed} kr men är nu ${field.now} kr. SRU-filen tar inte med den förrän du bekräftar den igen i bokslutets deklarationssteg.`,
      ),
    ],
  }
}

/** withConfirmedNeSida2 as the step the kernel's NE doors take (lib/reports/filing-report-service.ts). */
export function neSida2Step(ctx: OperationContext, periodId: string, declaration: NEDeclaration): Promise<NEDeclaration> {
  return withConfirmedNeSida2(ctx.supabase, ctx.companyId, periodId, declaration)
}
