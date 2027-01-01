import 'server-only'
import { dbError } from '@/lib/errors/db-error'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext } from '@/lib/operations/types'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { createExpenseClaim } from '@/lib/expenses/expense-claim-actions'
import { linkBasisColumns } from '@/lib/links/stamp'
import { isoDateSchema } from '@/lib/invariants/zod'
import { receivedFileType } from '@/lib/core/documents/file-type'

/**
 * Hallon (mobile subscriptions paid privately) receipts fetched by the private browser worker,
 * registered as utlägg: one expense claim per receipt on 6212 Mobiltelefon with its 25 % VAT,
 * the receipt PDF as underlag. A receipt is never registered twice: the claim carries the
 * receipt number in its metadata.
 */
export const HALLON_EXPENSE_ACCOUNT = '6212'
export const HALLON_SOURCE = 'hallon'

const isoDate = isoDateSchema
const money = z.number().finite().nonnegative().max(1_000_000)

export const HallonBundleSchema = z.object({
  source: z.literal(HALLON_SOURCE),
  receipts: z.array(z.object({
    number: z.string().regex(/^\d{4,20}$/),
    kind: z.enum(['receipt', 'invoice']),
    date: isoDate,
    total: money.positive(),
    vat: money,
    phone: z.string().regex(/^0\d{6,11}$/).nullable(),
    periodFrom: isoDate.nullable(),
    periodTo: isoDate.nullable(),
    hasSpecification: z.boolean(),
    fileName: z.string().min(1).max(200),
    archived: z.boolean(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    pdf: z.string().min(1),
    /** Hallon's detailed specification of the same payment, attached as extra underlag. */
    specFileName: z.string().min(1).max(200).optional(),
    specSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    specPdf: z.string().min(1).optional(),
  }).refine(r => r.vat < r.total, { message: 'VAT must be below the total' })).max(100),
})
export type HallonBundle = z.infer<typeof HallonBundleSchema>
export type HallonReceipt = HallonBundle['receipts'][number]

export function hallonDescription(receipt: Pick<HallonReceipt, 'phone' | 'number' | 'kind'>) {
  const what = receipt.kind === 'invoice' ? 'faktura' : 'kvitto'
  return `Mobilsurf Hallon${receipt.phone ? ` ${receipt.phone}` : ''} - Mobiltelefon (${what} ${receipt.number})`
}

const nextDay = (date: string) => {
  const day = new Date(`${date}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() + 1)
  return day.toISOString().slice(0, 10)
}

/**
 * The first receipt date the worker needs to fetch. Claims registered here carry their receipt
 * number, so their newest date is included again (same-day receipts dedupe by number). Hallon
 * utlägg booked before this feature (verifikat named "Mobilsurf Hallon", e.g. from Bokio) have
 * no number: the fetch starts the day after the newest of them.
 */
export async function hallonFromDate(supabase: SupabaseClient, companyId: string): Promise<string | undefined> {
  const [{ data: claim, error: claimError }, { data: legacy, error: legacyError }] = await Promise.all([
    supabase.from('expense_claims').select('expense_date')
      .eq('company_id', companyId).or(`metadata->>source.eq.${HALLON_SOURCE},description.ilike.Mobilsurf Hallon%`)
      .order('expense_date', { ascending: false }).limit(1).maybeSingle(),
    supabase.from('journal_entries').select('entry_date')
      .eq('company_id', companyId).eq('status', 'posted').ilike('description', 'Mobilsurf Hallon%')
      .order('entry_date', { ascending: false }).limit(1).maybeSingle(),
  ])
  if (claimError) throw dbError(claimError, 'Hallon claims cutoff')
  if (legacyError) throw dbError(legacyError, 'Hallon legacy cutoff')
  const claimDate = (claim as { expense_date?: string } | null)?.expense_date
  const legacyDate = (legacy as { entry_date?: string } | null)?.entry_date
  const candidates = [claimDate, legacyDate ? nextDay(legacyDate) : undefined].filter((d): d is string => Boolean(d))
  return candidates.sort().at(-1)
}

export interface HallonRegistration {
  number: string
  date: string
  total: number
  fileName: string
  archived: boolean
  outcome: 'registered' | 'already_registered' | 'failed'
  claimId?: string
  error?: string
}

/** Receipt numbers already registered as Hallon utlägg in this company. */
export async function registeredHallonNumbers(supabase: SupabaseClient, companyId: string): Promise<Set<string>> {
  // Claims made here carry the number in metadata; claims registered by hand with the same
  // description ("... (kvitto <nummer>)") count as well.
  const { data: existing, error } = await supabase.from('expense_claims').select('metadata, description')
    .eq('company_id', companyId).or(`metadata->>source.eq.${HALLON_SOURCE},description.ilike.Mobilsurf Hallon%`)
  if (error) throw new Error(`Hallon claim lookup failed: ${error.message}`)
  const numbers = new Set<string>()
  for (const row of (existing ?? []) as { metadata: { receipt_number?: string } | null; description: string | null }[]) {
    const number = row.metadata?.receipt_number ?? /\((?:kvitto|faktura) (\d{4,20})\)/.exec(row.description ?? '')?.[1]
    if (number) numbers.add(number)
  }
  return numbers
}

/**
 * Receipt numbers already registered on or after `fromDate`: the worker skips those payment rows
 * (rows before fromDate are skipped by date). At most 200, the worker's limit.
 */
export async function hallonKnownNumbersSince(supabase: SupabaseClient, companyId: string, fromDate: string | undefined): Promise<string[]> {
  if (!fromDate) return []
  const { data, error } = await supabase.from('expense_claims').select('metadata, description')
    .eq('company_id', companyId).gte('expense_date', fromDate)
    .or(`metadata->>source.eq.${HALLON_SOURCE},description.ilike.Mobilsurf Hallon%`)
    .limit(200)
  if (error) return []
  const numbers = new Set<string>()
  for (const row of (data ?? []) as { metadata: { receipt_number?: string } | null; description: string | null }[]) {
    const number = row.metadata?.receipt_number ?? /\((?:kvitto|faktura) (\d{4,20})\)/.exec(row.description ?? '')?.[1]
    if (number) numbers.add(number)
  }
  return [...numbers]
}

/** What the review shows: the facts of each fetched receipt, without its PDF bytes. */
export async function hallonReceiptReview(supabase: SupabaseClient, companyId: string, bundle: HallonBundle) {
  const known = await registeredHallonNumbers(supabase, companyId)
  return [...bundle.receipts]
    .sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number))
    .map(({ pdf: _pdf, sha256: _sha, specPdf, specSha256: _specSha, ...facts }) => ({
      hasDetailedSpecification: Boolean(specPdf),
      ...facts, description: hallonDescription(facts), expense_account: HALLON_EXPENSE_ACCOUNT, registered: known.has(facts.number),
    }))
}

/** Who paid: an employee (liability 2820) or the owner by name (2893 in an AB). */
export type HallonClaimant = { employee_id: string } | { claimant_name: string }

/**
 * Register the chosen receipts of the bundle (all when `numbers` is omitted) that have no claim
 * yet. Each receipt stands alone: one failure does not stop the others.
 */
export async function registerHallonReceipts(
  ctx: OperationContext,
  bundle: HallonBundle,
  claimant: HallonClaimant,
  numbers?: readonly string[],
): Promise<HallonRegistration[]> {
  const { supabase, companyId, userId } = ctx
  const known = await registeredHallonNumbers(supabase, companyId)
  const chosen = numbers ? new Set(numbers) : null

  const results: HallonRegistration[] = []
  for (const receipt of [...bundle.receipts].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number))) {
    if (chosen && !chosen.has(receipt.number)) continue
    const base = { number: receipt.number, date: receipt.date, total: receipt.total, fileName: receipt.fileName, archived: receipt.archived }
    if (known.has(receipt.number)) { results.push({ ...base, outcome: 'already_registered' }); continue }
    try {
      const pdf = Buffer.from(receipt.pdf, 'base64')
      if (receivedFileType(pdf, '') !== 'application/pdf') throw new Error('not a PDF')
      if (createHash('sha256').update(pdf).digest('hex') !== receipt.sha256) throw new Error('checksum mismatch')
      const document = await uploadDocument(supabase, userId, companyId,
        { name: receipt.fileName, buffer: pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer, type: 'application/pdf' },
        { upload_source: 'api', dedupeByContent: true, extractionOwner: 'none' })
      const outcome = await createExpenseClaim(ctx, {
        description: hallonDescription(receipt),
        expense_date: receipt.date,
        amount: receipt.total,
        vat_amount: receipt.vat,
        currency: 'SEK',
        expense_account: HALLON_EXPENSE_ACCOUNT,
        ...claimant,
        document_id: document.id,
      })
      if (!outcome.ok) { results.push({ ...base, outcome: 'failed', error: outcome.code }); continue }
      if (outcome.dryRun) { results.push({ ...base, outcome: 'failed', error: 'DRY_RUN' }); continue }
      const claimId = (outcome.data as { id: string }).id
      const { error: metaError } = await supabase.from('expense_claims')
        .update({ metadata: { source: HALLON_SOURCE, receipt_number: receipt.number, phone: receipt.phone,
          period_from: receipt.periodFrom, period_to: receipt.periodTo, archive_file: receipt.fileName } })
        .eq('id', claimId).eq('company_id', companyId)
      if (metaError) ctx.log.warn('hallon claim metadata not saved', { claimId, error: metaError.message })
      const journalEntryId = (outcome.data as { journal_entry_id?: string | null }).journal_entry_id
      if (receipt.specPdf && journalEntryId) {
        try {
          const spec = Buffer.from(receipt.specPdf, 'base64')
          if (receivedFileType(spec, '') !== 'application/pdf') throw new Error('not a PDF')
          if (receipt.specSha256 && createHash('sha256').update(spec).digest('hex') !== receipt.specSha256) throw new Error('checksum mismatch')
          await uploadDocument(supabase, userId, companyId,
            { name: receipt.specFileName ?? `Hallon - ${receipt.number} - specifikation.pdf`, buffer: spec.buffer.slice(spec.byteOffset, spec.byteOffset + spec.byteLength) as ArrayBuffer, type: 'application/pdf' },
            { upload_source: 'api', journal_entry_id: journalEntryId, linkBasis: linkBasisColumns('user_created', { source_system: HALLON_SOURCE, reference: receipt.number }), extractionOwner: 'none' })
        } catch (failure) {
          // The claim stands with its receipt; only the extra specification is missing.
          ctx.log.warn('hallon specification not attached', { receipt: receipt.number, error: (failure as Error).message })
        }
      }
      known.add(receipt.number)
      results.push({ ...base, outcome: 'registered', claimId })
    } catch (failure) {
      ctx.log.error('hallon receipt registration failed', failure as Error, { receipt: receipt.number })
      results.push({ ...base, outcome: 'failed', error: 'REGISTRATION_FAILED' })
    }
  }
  return results
}
