import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext } from '@/lib/operations/types'
import type { NEDeclaration, NESida1Answers } from '@/lib/reports/ne-bilaga/types'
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
 * The owner's sida 1 answers (Allmänna uppgifter) as the file states them,
 * and a warning for each question not answered yet, quoting Skatteverket's
 * NE instructions. Pure. Passiv näringsverksamhet (7021) follows the
 * egenavgift category the owner chose.
 */
export function neSida1Answers(inputs: NeDeclarationInputs): { answers: NESida1Answers; warnings: string[] } {
  const answers: NESida1Answers = {
    ...(inputs.verksamhetensArt ? { verksamhetensArt: inputs.verksamhetensArt } : {}),
    passiv: inputs.category === 'passive',
    ...(inputs.vanligtArsbokslut !== undefined ? { vanligtArsbokslut: inputs.vanligtArsbokslut } : {}),
    ...(inputs.uppdragstagare !== undefined ? { uppdragstagare: inputs.uppdragstagare } : {}),
  }
  const warnings: string[] = []
  if (answers.vanligtArsbokslut === undefined) {
    warnings.push(
      'Ange i bokslutets deklarationssteg om årsbokslutet är förenklat eller vanligt. Skatteverket: "Du som har gjort ett vanligt årsbokslut enligt allmänna principer ska kryssa i denna ruta. Du som gjort ett förenklat årsbokslut ska inte kryssa i denna ruta." Tills dess lämnar SRU-filen rutan (7023) tom, som för ett förenklat årsbokslut.',
    )
  }
  if (answers.uppdragstagare === undefined) {
    warnings.push(
      'Ange i bokslutets deklarationssteg om en uppdragstagare har hjälpt till med årsbokslutet. Skatteverket: "Kryssa i ja-rutan om ditt årsbokslut har upprättats med hjälp av en uppdragstagare som är sakkunnig inom bokföringsområdet (till exempel en redovisningskonsult eller revisor)." Tills dess har SRU-filen varken ja (8046) eller nej (8047).',
    )
  }
  return { answers, warnings }
}

/**
 * The declaration with the owner's sida 1 answers (sida1) and the confirmed
 * sida 2 figures that still hold (sida2Confirmed), with a warning for each
 * question not answered and each figure that moved. Every NE door builds
 * through here: the dashboard download, and the v1 and MCP doors through
 * neSida2Step. Only this year's saved inputs count: carried ones are a
 * proposal nobody saved.
 */
export async function withConfirmedNeSida2(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  declaration: NEDeclaration,
): Promise<NEDeclaration> {
  const loaded = await loadNeDeclarationInputs(supabase, companyId, fiscalPeriodId)
  const inputs: NeDeclarationInputs = loaded.source === 'saved' ? loaded.inputs : {}
  const sida1 = neSida1Answers(inputs)
  const confirmed = inputs.confirmedSida2 ?? {}
  let fields: Array<{ ruta: NeSida2Ruta; amount: number }> = []
  let moved: Array<{ ruta: NeSida2Ruta; confirmed: number; now: number }> = []
  if (Object.keys(confirmed).length > 0) {
    // Checked against the declaration this door files, not a second build.
    const preview = await computeEfDeclarationPreview(
      supabase,
      companyId,
      fiscalPeriodId,
      { ...(inputs as EfDeclarationPreviewInput), entityType: 'enskild_firma' },
      declaration,
    )
    ;({ fields, moved } = confirmedSida2Fields(confirmed, preview.rutor))
  }
  return {
    ...declaration,
    sida1: sida1.answers,
    sida2Confirmed: fields,
    warnings: [
      ...declaration.warnings,
      ...sida1.warnings,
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
