/**
 * The K3 case's årsredovisningar as files: the PDF and the iXBRL document of
 * the version the board signed each K3 year, from the functions behind the
 * dashboard's and v1's downloads. The clock stands a few days after the
 * årsstämma, which is when the fastställelseintyg is signed.
 */
import fs from 'node:fs'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getArsredovisningIxbrlFile, getArsredovisningPdfFile } from '@/lib/bokslut/arsredovisning/file-service'
import { createLogger } from '@/lib/logger'
import { installSimClock, setSimDay } from '../clock'
import { addDays, weekday } from '../generate'
import type { K3State } from './build'
import { generateK3Company, K3_YEARS } from './generate'
import { k3File, K3_FILES_DIRECTORY } from './paths'

/** Writes the files and answers their paths. */
export async function writeK3Files(supabase: SupabaseClient, state: K3State): Promise<string[]> {
  installSimClock()
  process.env.K3_ARSREDOVISNING_COMPANY_IDS = state.companyId
  fs.mkdirSync(K3_FILES_DIRECTORY, { recursive: true })
  const ctx = { supabase, companyId: state.companyId, userId: state.userId, log: createLogger('sim-k3') }
  const written: string[] = []
  for (const year of K3_YEARS) {
    const meeting = generateK3Company().find((event) => event.type === 'annual_meeting' && event.year === year)!
    setSimDay(weekday(addDays(meeting.date, 3)))
    const query = { fiscal_period_id: state.fiscalPeriods[year], version_id: state.versions[year] }
    if (!query.version_id) throw new Error(`no signed årsredovisning for ${year}`)
    for (const [type, file] of [
      ['xhtml', await getArsredovisningIxbrlFile(ctx, query, { leaseLiveRead: false })],
      ['pdf', await getArsredovisningPdfFile(ctx, query, { leaseLiveRead: false })],
    ] as const) {
      if (!file.ok) throw new Error(`no ${type} for ${year}: ${file.code} ${file.error instanceof Error ? file.error.message : ''}`)
      if (file.dryRun) throw new Error(`the ${type} for ${year} answered a dry run`)
      fs.writeFileSync(k3File(year, type), file.data.bytes)
      written.push(k3File(year, type))
    }
  }
  return written
}
