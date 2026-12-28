import { planSIEResync, type SIEResyncPlan } from './sie-resync'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CreateJournalEntryInput, EntityType } from '@/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ORE_ROUNDING_ACCOUNT, roundOre, sumOre } from '@/lib/money'
import { buildSIEAccountRows } from './account-sync'
import { mappingsToMap } from './account-mapper'
import { collectSIEDimensionUsage } from './sie-dimensions'
import { buildSIEMigrationAdjustmentEntry, buildSIEOpeningBalanceEntry, prepareSIEVouchers, resolveAccumulatingDimensions, resultClosingMovementsOf, seriesNumberedInOrder, sourceVouchersOf, validateIBBalance,
  SIE_ADJUSTED_SKIP_REASONS, sieBookedBalances, type SIEPendingNumberGaps } from './sie-import'
import { getEffectiveObjectOpeningBalances, getEffectiveOpeningBalances, hasOpeningBalanceVoucherCandidate, parseSIEFile,
  selectObjectOpeningBalances, type ObjectOpeningBalanceSource } from './sie-parser'
import { dimensionBagKey } from '@/lib/bookkeeping/dimension-carry'
import { isResultClosingDay } from '@/lib/bookkeeping/result-closing-day'
import { dimensionValueSnapshot, emitDimensionValuesCreated, type DimensionValueRow } from '@/lib/dimensions/value-events'
import { archivedDimensionIssues } from '@/lib/bookkeeping/dimension-resolver'
import { DimensionValidationError } from '@/lib/bookkeeping/dimension-errors'
import { defaultOpeningBalanceSeries } from './opening-balance-defaults'
import { isBasInternalAccount } from '@/lib/bookkeeping/result-account-ranges'
import { chunkSIEEntries, exceedsSIEEntryLimits, hashSIEPayload, SIE_JOB_VERSION, SIE_LIMITS, sieFinalOrdinals, type SIEJob,
  type SIEPreparedEntry } from './sie-job-contract'
import type { OpeningBalanceSplitRefusal } from './sie-object-balances'
import { openingDifferenceToBook } from './sie-continuity'
import { openingDifferenceEntry, openingDifferenceRefusal } from './sie-opening-difference'
import { class9MovementsOf, class9OffZeroNotice, type Class9Movements } from './sie-class9'
import { applySIEFiscalYear, assertSIEReportingAccounts, readSIEJobSource, SIEJobValidationError, validateSIEAccountingAmounts, validateSIEJobInput, validateSIEReportingMappings, type SIEJobInput } from './sie-jobs'
import type { OpeningBalanceDifference, ParsedSIEFile, SIEVoucher, SIEVoucherMonths } from './types'
import { splitVouchersByMonth, voucherMonthsOf } from './sie-voucher-months'
import { scanSieForCp1252Artifacts, formatSieArtifactWarning } from './sie-artifact-scan'
import { SIEJobMappingsSchema, SIEJobOptionsSchema } from '@/lib/api/schemas'
import { resolveCompanyEntityType, resultClosingAccounts } from '@/lib/company/entity-type'
import { appendConflictRefusal, appendInvalidRefusal, appendNothingNewRefusal, appendOutsideYearRefusal, changedLeftOutVouchers, class9LeftNotice,
  countPartlyBooked, invalidSkippedVouchers, partlyBookedWarning, prepareSIEAppendParts, readSIEAppendVerdicts, selectSIEAppendEntries, numberedVouchersOf, withClass9OfYear, yearRowMonths,
  type SIEPartlyBookedCount } from './sie-append'

// Disjoint namespaces keep immutable receipts stable when work resumes.
export const SIE_CHECKPOINTS = { accounts: 0, dimensions: 10_000, values: 20_000,
  mappings: 40_000, names: 50_000, noDocuments: 60_000, resultTransfer: 90_000, snapshot: 100_000, prepared: 200_000 } as const

type VoucherPreparation = ReturnType<typeof prepareSIEVouchers>
export interface PreparedSummary {
  entries: number
  skipped: VoucherPreparation['skippedDetails']
  movements: Array<[string, number]>
  firstChunk: number
  chunkCount: number
}
interface Snapshot { parsed: ParsedSIEFile; voucherGroups: number; hasCurrentYearIb: boolean; sourceSeries: string[];
  metadataGroups:number; artifactWarning?:string; openingBalanceVoucherCandidate?:boolean
  /** seriesNumberedInOrder over the whole file; absent in a snapshot sealed before it, which holds no missing number. */
  numberedInOrder?:string[] }
interface PreparationTotals {
  entries:number; movements:Array<[string,number]>; skippedSample:VoucherPreparation['skippedDetails']
  openingEntries?:number
  skippedCounts:{empty:number;unbalanced:number;unmapped:number;singleLine:number;total:number}
  /** An append (sie-append.ts): the file's vouchers left out because the books hold them. */
  append?:SIEAppendCounts
  /** An append: the added vouchers with rows dated in another month (sie-voucher-months.ts). */
  voucherMonths?:SIEVoucherMonths
  /** An append: the added vouchers that some booked verifikat look like a part of. */
  partlyBooked?:SIEPartlyBookedCount
  /** An append: the parts past the first of the file's vouchers so far, each with a place after the file's last (prepareSIEAppendParts). */
  furtherParts?:number
  /** Skipped vouchers whose number the next group's first booked voucher of the series holds. */
  pendingNumberGaps?:SIEPendingNumberGaps
  /** The last source number per series, so a number missing across a group boundary is held too. */
  lastSourceNumbers?:Record<string,number>
  /** Net per account of the file's resultatavslut among the booked vouchers (crm#1727); absent before it was recorded. */
  resultClosingMovements?:Array<[string,number]>
  /** The groups' SIESourceVouchers added up; absent in a job that began before it was recorded. */
  sourceVouchers?:{ leftOut:Array<[string,number]>; offBalance:number }
}
export interface SIEAppendCounts { present:number; possibleDuplicatesSkipped:number; possibleDuplicatesIncluded:number }

/** What a preparation reads of its job, and moves forward. */
export type SIEPreparationJob = Pick<SIEJob,'id' | 'company_id' | 'user_id' | 'fiscal_period_id' | 'fiscal_year_start' | 'fiscal_year_end'
  | 'file_hash' | 'manifest' | 'prepared_through'> & Partial<Pick<SIEJob,'execution_actor_id'>>

/**
 * Where a preparation reads its file from and leaves its work. A job's is the
 * database (jobStore). A dry run's is memory (sie-voucher-preview.ts), so what
 * it shows is what the job would save, decided by the same code.
 */
export interface SIEPreparationStore {
  source(): Promise<string>
  /** A saved 'prepare' chunk. */
  read<T>(chunkNo: number): Promise<T | null>
  /** One step of the job, by the name of its RPC. */
  write(step: string, args: Record<string, unknown>): Promise<unknown>
  /** Tell the rest of the app which dimension values the file brought; false when the deadline passed first. */
  announce(deadline: number): Promise<boolean>
}

function jobStore(supabase: SupabaseClient, job: SIEJob): SIEPreparationStore {
  return {
    source: () => readSIEJobSource(supabase,job),
    read: chunkNo => readCheckpoint(supabase,job,chunkNo),
    write: (step,args) => sieJobRPC(supabase,job,step,args),
    announce: deadline => announceCreatedDimensionValues(supabase,job,deadline),
  }
}

/** One step's arguments as they are sent. Refuses the ones over what a step may carry. */
export function encodeSIEStep(name: string, args: Record<string, unknown>): string {
  // A saved chunk may be one voucher of voucherBytes, plus the arguments around it.
  const [maxBytes,limit] = name === 'save_sie_import_chunk' ? [SIE_LIMITS.voucherBytes+1024,'8 MB'] : [SIE_LIMITS.chunkBytes,'1 MB']
  const encoded = JSON.stringify(args)
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    throw new SIEJobValidationError(`Importsteget ${name} överskrider gränsen på ${limit}. Dela upp filens metadata och försök igen.`)
  }
  return encoded
}

export async function sieJobRPC<T = unknown>(supabase: SupabaseClient, job: SIEJob, name: string, args: Record<string, unknown> = {}): Promise<T> {
  encodeSIEStep(name,args)
  const { data, error } = await supabase.rpc(name, { p_company_id: job.company_id, p_import_id: job.id,
    p_worker_id: job.worker_id, p_attempt: job.job_attempt, ...args })
  if (error) throw Object.assign(new Error(error.message), { code: error.code })
  return data as T
}

export async function readCheckpoint<T>(supabase: SupabaseClient, job: Pick<SIEJob,'id' | 'company_id'>, number: number): Promise<T | null> {
  const { data, error } = await supabase.from('sie_import_chunks').select('payload').eq('company_id', job.company_id)
    .eq('import_id',job.id).eq('phase','prepare').eq('chunk_no',number).maybeSingle()
  if (error) throw new Error(error.message)
  return data ? data.payload?.[0] as T : null
}

async function saveCheckpoint(store: SIEPreparationStore, number: number, value: unknown): Promise<void> {
  await store.write('save_sie_import_chunk',{p_phase:'prepare',p_chunk_no:number,p_payload:[value]})
}

export async function applyMetadata(supabase: SupabaseClient, job: SIEJob, kind: string, number: number, payload: unknown[]): Promise<Record<string, unknown>> {
  return sieJobRPC(supabase,job,'apply_sie_import_metadata',{p_kind:kind,p_chunk_no:number,p_payload:payload})
}

async function checkpointProgress(store: SIEPreparationStore, job: SIEPreparationJob, manifest: Record<string, unknown>, position: number): Promise<void> {
  await store.write('checkpoint_sie_preparation',{p_manifest:manifest,p_position:position})
  job.manifest = manifest
  job.prepared_through = position
}

/** No parser or mapping upgrade may reinterpret an accepted execution. */
export function jobInput(job: Pick<SIEJob,'manifest' | 'file_hash'>): SIEJobInput {
  const input = job.manifest.input as SIEJobInput | undefined
  if (!input || input.version !== SIE_JOB_VERSION || input.sourceHash !== job.file_hash) {
    throw new SIEJobValidationError('Importens formatversion stöds inte av denna driftsättning. Återställ rätt version eller ångra importen.')
  }
  const mappings = SIEJobMappingsSchema.safeParse(input.mappings)
  const options = SIEJobOptionsSchema.safeParse(input.options)
  if (!mappings.success || !options.success) throw new SIEJobValidationError('Importens kontokopplingar eller inställningar är ogiltiga.')
  // checkSIEJob seals it only with vouchers. A job sealed before it did so reads its file whole too.
  if (!options.data.importTransactions) delete options.data.splitVouchersByMonth
  const checkedMappings = new Map(mappings.data.map(mapping => [mapping.sourceAccount, mapping]))
  // Accepted jobs retain their original checkpoint positions across upgrades.
  // Identical duplicates are safe within a checkpoint; removing them globally
  // here could shift rows past metadata checkpoints that already completed.
  return { ...input, mappings:input.mappings.map(mapping => checkedMappings.get(mapping.sourceAccount)!),
    options:{...options.data,filename:input.options.filename} }
}

function reviveVoucher(value: SIEVoucher): SIEVoucher {
  return { ...value, date: new Date(value.date), registrationDate: value.registrationDate ? new Date(value.registrationDate) : undefined,
    lines: value.lines.map(line => line.date ? {...line,date:new Date(line.date)} : line) }
}

/**
 * Source voucher groups per read. The read runs between the worker's last
 * lease renewal and complete_sie_import_job, which needs the 2-minute lease
 * still alive: a 150 000-voucher year has about 750 groups, one request each
 * before. Twenty groups of at most 1 MiB, or one voucher each when larger,
 * keep a response bounded.
 */
const SOURCE_GROUPS_PER_READ = 20

/** Every source voucher, revived. Read before complete_sie_import_job, which deletes the groups. */
export async function readSIESourceVouchers(supabase: SupabaseClient, job: SIEJob, groups: number): Promise<SIEVoucher[]> {
  const vouchers: SIEVoucher[] = []
  for (let first = 0; first < groups; first += SOURCE_GROUPS_PER_READ) {
    const count = Math.min(SOURCE_GROUPS_PER_READ, groups - first)
    const start = SIE_CHECKPOINTS.snapshot + 1 + first
    const { data, error } = await supabase.from('sie_import_chunks').select('chunk_no,payload')
      .eq('company_id',job.company_id).eq('import_id',job.id).eq('phase','prepare')
      .gte('chunk_no',start).lt('chunk_no',start + count).order('chunk_no').range(0,count - 1)
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as Array<{ chunk_no: number; payload: [SIEVoucher[]] | null }>
    if (rows.length !== count) throw new Error('SIE source group missing')
    for (const row of rows) {
      const raw = row.payload?.[0]
      if (!raw) throw new Error('SIE source group missing')
      for (const voucher of raw) vouchers.push(reviveVoucher(voucher))
    }
  }
  return vouchers
}

// Appended keys only: the metadata groups before them keep their shape.
// The object balances (#OIB/#OUB, issue #3313) split the IB per project.
const SNAPSHOT_ARRAYS = ['accounts','openingBalances','closingBalances','resultBalances','dimensions','dimensionValues','issues',
  'objectOpeningBalances','objectClosingBalances'] as const
const SNAPSHOT_METADATA = 300_000
type MetadataItem = {sourceId:string; key:typeof SNAPSHOT_ARRAYS[number]; value:unknown}

export async function readSIESnapshot(supabase:SupabaseClient,job:Pick<SIEJob,'id' | 'company_id'>):Promise<Snapshot> {
  const snapshot = await readCheckpoint<Snapshot>(supabase,job,SIE_CHECKPOINTS.snapshot)
  if (!snapshot) throw new Error('SIE source checkpoint missing')
  const groups = await fetchAllRows<{payload:[MetadataItem[]]}>(({from,to}) => supabase.from('sie_import_chunks')
    .select('payload').eq('company_id',job.company_id).eq('import_id',job.id).eq('phase','prepare')
    .gte('chunk_no',SNAPSHOT_METADATA).lt('chunk_no',SNAPSHOT_METADATA+snapshot.metadataGroups).order('chunk_no').range(from,to))
  if (groups.length !== snapshot.metadataGroups) throw new Error('SIE metadata checkpoint missing')
  // A snapshot sealed before the object balances were parsed has no such
  // keys at all; the ??= keeps it readable (no split, as it was imported).
  const arrays = snapshot.parsed as unknown as Record<string, unknown[] | undefined>
  for (const group of groups) for (const item of group.payload[0]) {
    (arrays[item.key] ??= []).push(item.value)
  }
  return snapshot
}

/**
 * The file's #UB rows, read back from the metadata groups: the root snapshot
 * is sealed with every SNAPSHOT_ARRAYS key emptied, so a parsed file read with
 * readCheckpoint has none.
 */
export async function readSIEClosingBalances(supabase:SupabaseClient,job:SIEJob):Promise<ParsedSIEFile['closingBalances']> {
  return (await readSIESnapshot(supabase,job)).parsed.closingBalances
}

function boundedChunks<T extends {sourceId:string;lines:unknown[]}>(entries:T[]):T[][] {
  try { return [...chunkSIEEntries(entries)] }
  catch (error) { throw new SIEJobValidationError(error instanceof Error ? error.message : 'SIE-posten är för stor.') }
}

/**
 * The bounded parser runs before ledger work. Its output is checkpointed in
 * bounded immutable groups. Once sealed, subsequent workers use that output,
 * including the original global IB classification, without parsing again.
 */
async function snapshotSource(supabase: SupabaseClient, job: SIEPreparationJob, deadline: number, store: SIEPreparationStore): Promise<Snapshot | null> {
  const input = jobInput(job)
  if (job.manifest.snapshotComplete) {
    return readSIESnapshot(supabase,job)
  }
  const content = await store.source()
  let parsed = parseSIEFile(content)
  applySIEFiscalYear(parsed,input.fiscalYear)
  validateSIEJobInput(content,parsed,input.mappings,input.options)
  // From here on a voucher's parts are the file's vouchers. An append compares its vouchers with the books as the
  // file has them, and splits what it adds. What was done with the rows is told when the import is done.
  const append = input.options.onExistingPeriod === 'append'
  const mapped = mappingsToMap(input.mappings)
  const voucherMonths = input.options.importTransactions && !append ? voucherMonthsOf(parsed,{mapped}) : null
  if (input.options.splitVouchersByMonth && !append) parsed = splitVouchersByMonth(parsed,mapped)
  if (parsed.stats.fiscalYearStart! < job.fiscal_year_start || parsed.stats.fiscalYearEnd! > job.fiscal_year_end) {
    throw new SIEJobValidationError('SIE-filens räkenskapsår stämmer inte med importens period.')
  }
  const groups = boundedChunks(parsed.vouchers.map(v => ({ ...v, sourceId: `${v.series}${v.number}` })))
  const metadata = boundedChunks(SNAPSHOT_ARRAYS.flatMap(key => (parsed[key] ?? []).map((value,index) => ({sourceId:`${key}:${index+1}`,key,value,lines:[]}))))
  const artifactScan = scanSieForCp1252Artifacts(parsed)
  const snapshot: Snapshot = { parsed: { ...parsed, vouchers: [] }, voucherGroups: groups.length,
    openingBalanceVoucherCandidate:hasOpeningBalanceVoucherCandidate(parsed),
    metadataGroups:metadata.length,artifactWarning:artifactScan.flagged ? formatSieArtifactWarning(artifactScan) : undefined,
    sourceSeries:[...new Set(parsed.vouchers.map(v => v.series || input.options.voucherSeries || 'B'))],
    hasCurrentYearIb: getEffectiveOpeningBalances(parsed).balances.length > 0,
    numberedInOrder: seriesNumberedInOrder(parsed.vouchers) }
  // Save the effective set as well: the global OB-voucher check must not be
  // repeated on a subset of the file during mapping/finalization.
  const effective = getEffectiveOpeningBalances(parsed)
  const root = {...snapshot,parsed:{...snapshot.parsed}}
  for (const key of SNAPSHOT_ARRAYS) root.parsed[key] = []
  await saveCheckpoint(store,SIE_CHECKPOINTS.snapshot,root)
  for (let n = Number(job.manifest.snapshotMetadataThrough ?? 0); n < metadata.length; n++) {
    if (Date.now() > deadline) return null
    await saveCheckpoint(store,SNAPSHOT_METADATA+n,metadata[n])
    await checkpointProgress(store,job,{...job.manifest,snapshotMetadataThrough:n+1},job.prepared_through)
  }
  const saved = Number(job.manifest.snapshotThrough ?? 0)
  for (let n = saved; n < groups.length; n++) {
    if (Date.now() > deadline) return null
    await saveCheckpoint(store,SIE_CHECKPOINTS.snapshot+1+n,groups[n])
    await checkpointProgress(store,job,{...job.manifest,snapshotThrough:n+1},job.prepared_through)
  }
  await checkpointProgress(store,job,{...job.manifest,snapshotComplete:true,
    effectiveOpeningBalances:effective.balances,derivedFromPriorYearUB:effective.derivedFromPriorYearUB,
    class9Movements:input.options.importTransactions ? class9MovementsOf(parsed) : {},
    ...(voucherMonths ? {voucherMonths} : {}),
    effectiveObjectOpeningSource:getEffectiveObjectOpeningBalances(parsed).source},job.prepared_through)
  return snapshot
}

async function createMetadata(store: SIEPreparationStore, job: SIEPreparationJob, snapshot: Snapshot, deadline: number, entityType: EntityType): Promise<boolean> {
  const input = jobInput(job)
  // The öresutjämning account (BAS 3740) takes the migration adjustment's öre;
  // the difference account takes the IB imbalance. Both must exist in the
  // chart before the entries post.
  const extras = [ORE_ROUNDING_ACCOUNT,resultClosingAccounts(entityType).closing].map(number => ({ sourceAccount:number,targetAccount:number,sourceName:'',targetName:'',confidence:1,matchType:'exact' as const,isOverride:false }))
  // An account outside BAS keeps the file's #SRU code, so the INK2 can file it.
  const rows = buildSIEAccountRows(job.company_id,job.user_id,[...extras,...input.mappings],{accounts:snapshot.parsed.accounts,entityType})
  for (let n = Number(job.manifest.accountsThrough ?? 0); n < rows.length; n += 100) {
    if (Date.now() > deadline) return false
    await store.write('apply_sie_import_metadata',{p_kind:'accounts',p_chunk_no:SIE_CHECKPOINTS.accounts+n/100,p_payload:rows.slice(n,n+100)})
    await checkpointProgress(store,job,{...job.manifest,accountsThrough:n+100},job.prepared_through)
  }
  // Include object-list references, even if the file omitted #OBJEKT.
  // Declared names land first; later groups only fill undeclared references.
  for (let group = Number(job.manifest.dimensionsGroup ?? -1); group < snapshot.voucherGroups; group++) {
    if (Date.now() > deadline) return false
    const vouchers = group < 0 ? [] : await store.read<SIEVoucher[]>(SIE_CHECKPOINTS.snapshot+1+group)
    if (!vouchers) throw new Error('SIE voucher snapshot missing')
    const usage = collectSIEDimensionUsage(group < 0 ? snapshot.parsed : {...snapshot.parsed,dimensions:[],dimensionValues:[],vouchers})
    if (usage.invalidCodes.size) throw new SIEJobValidationError(`Ogiltiga dimensionskoder: ${[...usage.invalidCodes].slice(0,5).join(', ')}`)
    const dimensions = [...usage.dims].map(([sie_dim_no,v]) => ({sie_dim_no,name:v.name,parent_sie_dim_no:v.parent ?? null}))
    const values = [...usage.values.values()].map(v => ({sie_dim_no:v.sieDimNo,code:v.code,name:v.name}))
    const plans = [['dimensions',dimensions],['dimension_values',values]] as const
    for (let kindIndex = Number(job.manifest.dimensionKind ?? 0); kindIndex < plans.length; kindIndex++) {
      const [kind,payload] = plans[kindIndex]
      for (let n = Number(job.manifest.dimensionRows ?? 0); n < payload.length; n += 100) {
        if (Date.now() > deadline) return false
        await store.write('apply_sie_import_metadata',{p_kind:kind,p_chunk_no:1_000_000+(group+1)*20_000+kindIndex*10_000+n/100,p_payload:payload.slice(n,n+100)})
        await checkpointProgress(store,job,{...job.manifest,dimensionRows:n+100},job.prepared_through)
      }
      await checkpointProgress(store,job,{...job.manifest,dimensionKind:kindIndex+1,dimensionRows:0},job.prepared_through)
    }
    await checkpointProgress(store,job,{...job.manifest,dimensionsGroup:group+1,dimensionKind:0,dimensionRows:0,
      taggedLines:Number(job.manifest.taggedLines ?? 0)+usage.taggedLines},job.prepared_through)
  }
  if (!await store.announce(deadline)) return false
  await checkpointProgress(store,job,{...job.manifest,metadataComplete:true},job.prepared_through)
  return true
}

/** Values announced per page; the manifest records how far the announcement got. */
const ANNOUNCE_PAGE = 200

/**
 * dimension_value.created for each value this import inserted
 * (created_by_import_id), once the registry step is done (accounted#193):
 * the RPC skips codes the company already has, so these are exactly the new
 * ones. A page at a time inside the invocation's budget, the position kept in
 * the manifest (dimensionValuesAnnounced), so a migration with thousands of
 * projects resumes where it stopped instead of announcing them again. Answers
 * false when the budget ran out first. A crash between a page's events and
 * its checkpoint repeats that page: at least once, like every event.
 */
export async function announceCreatedDimensionValues(supabase: SupabaseClient, job: SIEJob, deadline: number): Promise<boolean> {
  for (let from = Number(job.manifest.dimensionValuesAnnounced ?? 0); ; from += ANNOUNCE_PAGE) {
    if (Date.now() > deadline) return false
    const { data, error } = await supabase.from('dimension_values').select('id,dimension_id,code,name,is_active,start_date,end_date')
      .eq('company_id',job.company_id).eq('created_by_import_id',job.id).order('id').range(from,from+ANNOUNCE_PAGE-1)
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as DimensionValueRow[]
    if (rows.length === 0) return true
    const { data: dims, error: dimsError } = await supabase.from('dimensions').select('id,sie_dim_no,name')
      .eq('company_id',job.company_id).in('id',[...new Set(rows.map(row => row.dimension_id))])
    if (dimsError) throw new Error(dimsError.message)
    const dimById = new Map(((dims ?? []) as Array<{ id: string; sie_dim_no: number; name: string }>).map(d => [d.id,d]))
    await emitDimensionValuesCreated({ companyId: job.company_id, userId: job.execution_actor_id ?? job.user_id,
      values: rows.flatMap(row => { const dimension = dimById.get(row.dimension_id); return dimension ? [dimensionValueSnapshot(row,dimension)] : [] }) })
    await checkpointProgress(jobStore(supabase,job),job,{...job.manifest,dimensionValuesAnnounced:from+rows.length},job.prepared_through)
    if (rows.length < ANNOUNCE_PAGE) return true
  }
}

export async function jobAccountIds(supabase: SupabaseClient, job: Pick<SIEJob,'company_id'>): Promise<Map<string,string>> {
  const rows = await fetchAllRows<{ id:string;account_number:string }>(({from,to}) => supabase.from('chart_of_accounts')
    .select('id,account_number').eq('company_id',job.company_id).order('account_number').range(from,to))
  return new Map(rows.map(r => [r.account_number,r.id]))
}

export function toPrepared(input: CreateJournalEntryInput, job: Pick<SIEJob,'id'>, ordinal: number, accountIds: Map<string,string>): SIEPreparedEntry {
  // Generated vouchers contain one net line per mapped account and project
  // bag (the IB split per object, issue #3313), keeping the finalization
  // payload bounded even when many source accounts map together. Untagged
  // lines net per account exactly as before.
  const net = new Map<string,{account:string;dimensions:Record<string,string>;amount:number}>()
  for (const line of input.lines) {
    const dimensions = line.dimensions ?? {}
    const key = `${line.account_number}\u0000${dimensionBagKey(dimensions)}`
    const entry = net.get(key) ?? {account:line.account_number,dimensions,amount:0}
    entry.amount = roundOre(entry.amount+line.debit_amount-line.credit_amount)
    net.set(key,entry)
  }
  // The generated entries (sieFinalOrdinals): the IB and the migration adjustment. The booked IB difference names itself.
  return { sourceId:input.source_type === 'opening_balance' ? 'IB' : 'MIGRATION_ADJUSTMENT',sourceOrdinal:ordinal,
    sieImportId:job.id,series:input.voucher_series ?? 'M',date:input.entry_date,description:input.description,
    sourceSeries:null,sourceNumber:null,sourceType:input.source_type === 'opening_balance' ? 'opening_balance' : 'import',
    lines:[...net.values()].filter(({amount}) => amount !== 0).map(({account,dimensions,amount},index) => ({account_number:account,
      account_id:accountIds.get(account) ?? null,debit_amount:Math.max(amount,0),credit_amount:Math.max(-amount,0),
      currency:'SEK',line_description:input.description,sort_order:index,dimensions})) }
}

/**
 * The job's IB entry, split per project when the file has object balances
 * (issue #3313), else per account as always. The split is refused, and the
 * IB booked per account with a notice, in the two cases where it would
 * otherwise fail (or differ from) an import that ignored #OIB until now:
 * - the dimension registry refuses a tag: an archived project, since the
 *   import registers every other code of its file (archivedDimensionIssues).
 *   The job writers insert bags without the engine's registry check, so it is
 *   run here, app-side;
 * - the split IB exceeds one job entry's 20 000 lines / 8 MB, which
 *   chunkSIEEntries would refuse and fail the whole job.
 */
export async function prepareSIEOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  build: (split: boolean) => CreateJournalEntryInput | null,
  split: boolean,
  prepare: (input: CreateJournalEntryInput) => SIEPreparedEntry,
): Promise<{ prepared: SIEPreparedEntry; splitRefused?: OpeningBalanceSplitRefusal } | null> {
  const input = build(split)
  if (!input) return null
  const prepared = prepare(input)
  if (!split) return { prepared }
  let refusal: OpeningBalanceSplitRefusal | undefined
  if (exceedsSIEEntryLimits(prepared)) {
    refusal = { reason: 'line_limit', lines: prepared.lines.length }
  } else {
    const archived = await archivedDimensionIssues(supabase, companyId, input.lines)
    if (archived.length) refusal = { reason: 'registry', detail: new DimensionValidationError(archived).message }
  }
  if (!refusal) return { prepared }
  const untagged = build(false)
  return untagged ? { prepared: prepare(untagged), splitRefused: refusal } : null
}

/** Returns false when the invocation budget is spent; the next lease resumes. */
export async function prepareSIEJob(supabase: SupabaseClient, job: SIEJob, deadline: number): Promise<boolean> {
  return prepareSIEEntries(supabase,job,deadline,jobStore(supabase,job))
}

/** prepareSIEJob on a store: what an import writes is decided here, also for a dry run (sie-job-preview.ts). */
export async function prepareSIEEntries(supabase: SupabaseClient, job: SIEPreparationJob, deadline: number, store: SIEPreparationStore): Promise<boolean> {
  const input = jobInput(job)
  const snapshot = await snapshotSource(supabase,job,deadline,store)
  if (!snapshot) return false
  const incremental = input.options.onExistingPeriod === 'incremental'
  if (incremental && !job.manifest.incrementalPlan) {
    const fullSource = parseSIEFile(await store.source())
    applySIEFiscalYear(fullSource, input.fiscalYear)
    const plan = await planSIEResync(supabase,job.company_id,job.execution_actor_id ?? job.user_id,
      fullSource,input.mappings,input.options.voucherSeries)
    if (!plan) throw new SIEJobValidationError('Tidigare import kunde inte verifieras för omsynkningen.')
    await checkpointProgress(store,job,{...job.manifest,incrementalPlan:plan},job.prepared_through)
  }
  const newOrdinals = new Set((job.manifest.incrementalPlan as SIEResyncPlan | undefined)?.newOrdinals ?? [])
  const accountMap = mappingsToMap(input.mappings)
  validateSIEReportingMappings(snapshot.parsed,accountMap,input.options)
  // The IB difference lands on the form's result-closing account (2099 AB,
  // 2010 EF, 2069 ideell förening). The form is resolved at most once per
  // preparation, only when the chart step or the IB entry needs it; the
  // account is sealed in the manifest so finalize names the one actually used.
  let resolvedEntityType: Promise<EntityType> | null = null
  const entityType = () => (resolvedEntityType ??= resolveCompanyEntityType(supabase,job.company_id))
  const differenceAccount = () => entityType().then(form => resultClosingAccounts(form).closing)
  if (!job.manifest.metadataComplete && !await createMetadata(store,job,snapshot,deadline,await entityType())) return false
  const accountIds = await jobAccountIds(supabase,job)
  const totals: PreparationTotals = job.manifest.preparationTotals as PreparationTotals ?? {
    entries:0,movements:[],skippedSample:[],skippedCounts:{empty:0,unbalanced:0,unmapped:0,singleLine:0,total:0},sourceVouchers:{leftOut:[],offBalance:0},
  }
  let chunkNo = Number(job.manifest.preparedChunks ?? 0)
  let sourceOrdinal = job.prepared_through
  // An append writes only what the books do not hold, planned per group
  // against the books as they are now (sie-append.ts): a conflict or a
  // voucher that cannot be booked exactly as in the source fails the
  // preparation, so nothing of the file is written.
  const append = input.options.onExistingPeriod === 'append'
  // Sealed on the class 9 the year had when this was planned. Another append may have finished since and booked its first.
  const class9OfYear = append ? await withClass9OfYear(supabase,job.company_id,job.fiscal_period_id,
    job.manifest.class9Movements as Class9Movements | undefined ?? {},input.mappings) : null
  if (class9OfYear && class9OfYear !== input.mappings) {
    throw new SIEJobValidationError('En annan import har bokfört klass 9 på andra konton i räkenskapsåret sedan den här planerades. ' +
      'Gör importen igen, så bokförs den på samma konton.')
  }
  const sourceProgram = typeof job.manifest.source_program === 'string' ? job.manifest.source_program : null
  // Rows dated in another month than their voucher (sie-append.ts). Not booked by month, the voucher may still be so in the books.
  const rowsByMonth = input.options.splitVouchersByMonth === true
  let bookedByMonth: Promise<boolean> | undefined
  const readsParts = async () => rowsByMonth || await (bookedByMonth ??=
    yearRowMonths(supabase,job.company_id,job.fiscal_period_id,sourceProgram).then(({booked}) => booked))
  // A group is a part of the file: what the whole of it holds is read once, when a verdict asks (readSIEAppendVerdicts).
  let vouchersOfFile: Promise<ReadonlyMap<string, string>> | undefined
  const fileVouchers = () => (vouchersOfFile ??= store.source().then(content => numberedVouchersOf(parseSIEFile(content).vouchers)))
  // An append holds no numbers (sie-append.ts drops numberGap), so it gets no series to hold them in.
  const numberedInOrder = append ? undefined : new Set(snapshot.numberedInOrder ?? [])
  for (let group = Number(job.manifest.preparedGroups ?? 0); group < snapshot.voucherGroups; group++) {
    if (Date.now() > deadline) return false
    const raw = await store.read<SIEVoucher[]>(SIE_CHECKPOINTS.snapshot+1+group)
    if (!raw) throw new Error('SIE source group missing')
    const vouchers = raw.map(reviveVoucher)
    validateSIEReportingMappings({...snapshot.parsed,vouchers},accountMap,input.options,{wholeYear:false})
    const file = {...snapshot.parsed,vouchers}
    const prepared = input.options.importTransactions ? prepareSIEVouchers(file,
      accountMap,input.options.voucherSeries ?? 'B',job.id,{startOrdinal:sourceOrdinal,
        hasCurrentYearIb:snapshot.hasCurrentYearIb,accountIds,pendingNumberGaps:totals.pendingNumberGaps,
        numberedInOrder,lastSourceNumbers:totals.lastSourceNumbers}) : null
    if (prepared) {
      totals.pendingNumberGaps = prepared.pendingNumberGaps
      totals.lastSourceNumbers = prepared.lastSourceNumbers
    }
    let entries = prepared?.preparedEntries ?? []
    if (append && prepared) {
      const groupStart = sourceOrdinal
      const voucherAt = (ordinal:number) => vouchers[ordinal-groupStart]
      const {parts,further} = voucherMonthsOf(file) && await readsParts() ? prepareSIEAppendParts(file,entries,
        {mapped:accountMap,startOrdinal:groupStart,partOrdinal:snapshot.parsed.stats.totalVouchers+(totals.furtherParts ?? 0)},(part,startOrdinal) =>
          prepareSIEVouchers({...snapshot.parsed,vouchers:part},accountMap,input.options.voucherSeries ?? 'B',job.id,
            {startOrdinal,hasCurrentYearIb:snapshot.hasCurrentYearIb,accountIds}).preparedEntries) : {parts:undefined,further:0}
      if (further) totals.furtherParts = (totals.furtherParts ?? 0)+further
      const verdicts = await readSIEAppendVerdicts(supabase,job.company_id,job.fiscal_period_id,sourceProgram,entries,fileVouchers,parts)
      const selected = selectSIEAppendEntries(entries,verdicts,voucherAt,accountMap,input.options,rowsByMonth ? parts : undefined)
      selected.conflicts.push(...await changedLeftOutVouchers(supabase,job.company_id,job.fiscal_period_id,sourceProgram,prepared.skippedDetails))
      const outsideYear = appendOutsideYearRefusal(selected,voucherAt,file,rowsByMonth)
      if (outsideYear) throw new SIEJobValidationError(outsideYear.message)
      if (selected.conflicts.length) throw new SIEJobValidationError(appendConflictRefusal(selected.conflicts).message)
      const invalid = [...invalidSkippedVouchers(prepared.skippedDetails),...selected.invalid]
      if (invalid.length) throw new SIEJobValidationError(appendInvalidRefusal(invalid).message)
      entries = selected.entries
      const counts = totals.append ?? {present:0,possibleDuplicatesSkipped:0,possibleDuplicatesIncluded:0}
      totals.append = {present:counts.present+selected.present,
        possibleDuplicatesSkipped:counts.possibleDuplicatesSkipped+selected.possibleDuplicatesSkipped,
        possibleDuplicatesIncluded:counts.possibleDuplicatesIncluded+selected.possibleDuplicatesIncluded}
      totals.voucherMonths = voucherMonthsOf(file,{startOrdinal:groupStart,
        among:new Set(entries.map(entry => entry.sourceOrdinal)),counted:totals.voucherMonths}) ?? undefined
      if (selected.partlyBooked.length) totals.partlyBooked = countPartlyBooked(selected.partlyBooked,totals.partlyBooked)
    }
    if (incremental) entries = entries.filter(entry => newOrdinals.has(entry.sourceOrdinal))

    totals.openingEntries = (totals.openingEntries ?? 0)+entries.filter(entry => entry.sourceType === 'opening_balance').length
    if (totals.openingEntries > 1) throw new SIEJobValidationError('Filen innehåller flera ingående balansverifikationer. Granska dem före import.')
    const summary: PreparedSummary = {entries:entries.length,skipped:prepared?.skippedDetails ?? [],movements:[],firstChunk:chunkNo,chunkCount:0}
    const movements = new Map<string,number>()
    for (const entry of entries) for (const line of entry.lines) movements.set(line.account_number,
      roundOre((movements.get(line.account_number) ?? 0)+line.debit_amount-line.credit_amount))
    summary.movements = [...movements]
    // The resultatavslut among this group's vouchers, for the migration
    // adjustment's #RES comparison (resultClosingMovementsOf). The form's
    // account is only resolved when a voucher falls on a day a closing can.
    const yearEnd = snapshot.parsed.stats.fiscalYearEnd ?? job.fiscal_year_end
    if (entries.some(entry => isResultClosingDay(entry.date,yearEnd))) {
      const closing = resultClosingMovementsOf(entries,yearEnd,await differenceAccount())
      const recorded = new Map(totals.resultClosingMovements ?? [])
      for (const [account,amount] of closing) recorded.set(account,roundOre((recorded.get(account) ?? 0)+amount))
      totals.resultClosingMovements = [...recorded]
    }
    for (const payload of boundedChunks(entries)) {
      await store.write('save_sie_import_chunk',{p_phase:'vouchers',p_chunk_no:chunkNo++,p_payload:payload})
      summary.chunkCount++
    }
    await saveCheckpoint(store,SIE_CHECKPOINTS.prepared+group,summary)
    sourceOrdinal += raw.length
    totals.entries += summary.entries
    const aggregate = new Map(totals.movements)
    for (const [account,amount] of summary.movements) aggregate.set(account,roundOre((aggregate.get(account) ?? 0)+amount))
    totals.movements = [...aggregate]
    if (totals.sourceVouchers) {
      const {leftOut,offBalance} = sourceVouchersOf(vouchers,summary.skipped,accountMap)
      const known = new Map(totals.sourceVouchers.leftOut)
      for (const [account,amount] of leftOut) known.set(account,roundOre((known.get(account) ?? 0)+amount))
      totals.sourceVouchers = {leftOut:[...known],offBalance:roundOre(totals.sourceVouchers.offBalance+offBalance)}
    }
    for (const skipped of summary.skipped) {
      totals.skippedCounts.total++
      const key = skipped.reason === 'unmapped' ? 'unmapped' : skipped.reason === 'unbalanced' ? 'unbalanced' :
        skipped.reason === 'single_line' ? 'singleLine' : 'empty'
      totals.skippedCounts[key]++
    }
    const adjustment = [...totals.skippedSample,...summary.skipped.filter(s=>SIE_ADJUSTED_SKIP_REASONS.has(s.reason))]
    // The complete list remains in immutable group checkpoints. Retain only
    // boundary references needed in the generated voucher's description.
    totals.skippedSample = adjustment.length > 8 ? [adjustment[0],...adjustment.slice().sort((a,b)=>a.date.localeCompare(b.date)).slice(0,1),
      ...adjustment.slice().sort((a,b)=>b.date.localeCompare(a.date)).slice(0,1),adjustment[adjustment.length-1]] : adjustment
    await checkpointProgress(store,job,{...job.manifest,preparedGroups:group+1,preparedChunks:chunkNo,preparationTotals:totals},sourceOrdinal)
  }
  // An append's file states the whole year, and its batch is a part of it: never adjusted to the file's closing
  // balances. What it leaves out moves no balance (invalidSkippedVouchers refuses the rest).
  const adjustmentCount = append ? 0 : totals.skippedCounts.unbalanced+totals.skippedCounts.unmapped+totals.skippedCounts.singleLine
  if (adjustmentCount) {
    let validationSource = snapshot.parsed
    if (snapshot.openingBalanceVoucherCandidate === undefined) {
      // Older checkpoints omitted the global candidate flag. Re-read only for
      // validation; never reinterpret or replace their prepared entry payloads.
      validationSource = parseSIEFile(await store.source())
      applySIEFiscalYear(validationSource,input.fiscalYear)
    }
    validateSIEAccountingAmounts(validationSource,accountMap,{importTransactions:false,importOpeningBalances:false,
      migrationAdjustment:true,openingBalanceVoucherCandidate:snapshot.openingBalanceVoucherCandidate})
  }
  const movements = new Map(totals.movements)
  // Resumed preparation may already have checkpointed earlier voucher groups.
  // Class 9 got here only from class 9 (validateSIEReportingMappings, per group).
  const exceptClass9 = (accounts: Iterable<string>) => [...accounts].filter(account => !isBasInternalAccount(account))
  assertSIEReportingAccounts(exceptClass9(movements.keys()))
  // Use the globally resolved IB set from the sealed parse, including the
  // explicit absence of IB when a source voucher represents it instead.
  const parsed = sieBookedBalances(snapshot.parsed,job.manifest.effectiveOpeningBalances as ParsedSIEFile['openingBalances'],snapshot.hasCurrentYearIb)
  const finalEntries: SIEPreparedEntry[] = []
  // Every voucher group is prepared: sourceOrdinal is the first ordinal past them, and an append's further parts take the next.
  const finalOrdinals = sieFinalOrdinals(sourceOrdinal+(totals.furtherParts ?? 0))
  let rounding = 0
  let openingBalanceDifferenceAccount: string | undefined
  let openingBalanceSplitRefused: OpeningBalanceSplitRefusal | undefined
  if (input.options.importOpeningBalances && !job.manifest.prior_activity && snapshot.hasCurrentYearIb) {
    const validation = validateIBBalance(parsed,accountMap)
    rounding = validation.roundingAdjustment
    const used = new Set(snapshot.sourceSeries)
    const series = input.options.openingBalanceSeries?.trim().toUpperCase() || defaultOpeningBalanceSeries(used)
    openingBalanceDifferenceAccount = await differenceAccount()
    // The object rows of the source sealed at snapshot time (none for a job
    // snapshotted before object balances were parsed: booked untagged).
    const objectRows = selectObjectOpeningBalances(snapshot.parsed,
      (job.manifest.effectiveObjectOpeningSource as ObjectOpeningBalanceSource | undefined) ?? 'none')
    const accumulating = objectRows.length ? await resolveAccumulatingDimensions(supabase,job.company_id) : undefined
    const differenceAccountForIB = openingBalanceDifferenceAccount
    const opening = await prepareSIEOpeningBalance(supabase,job.company_id,split => {
      const entry = buildSIEOpeningBalanceEntry(job.fiscal_period_id,parsed,accountMap,rounding,series,differenceAccountForIB,
        split && accumulating ? {rows:objectRows,accumulating} : {rows:[]})
      if (entry && job.manifest.derivedFromPriorYearUB) entry.description += ' (härledda från föregående års utgående balans)'
      return entry
    },objectRows.length > 0,entry => toPrepared(entry,job,finalOrdinals.openingBalance,accountIds))
    if (opening) {
      finalEntries.push(opening.prepared)
      openingBalanceSplitRefused = opening.splitRefused
    }
  }
  // The year opens on last year's closing balance, and the submitter approved
  // a list of its differences from the file's #IB to have booked. Read again
  // here, before anything is posted: that list is booked, or the job stops. It
  // takes the IB's ordinal, which a year that carries forward leaves free.
  let openingBalanceDifference: OpeningBalanceDifference[] | undefined
  const approved = input.options.bookOpeningBalanceDifference
  if (approved) {
    const year = {periodId:job.fiscal_period_id,start:parsed.stats.fiscalYearStart ?? job.fiscal_year_start,
      end:parsed.stats.fiscalYearEnd ?? job.fiscal_year_end}
    // A year with nothing before it books the file's #IB itself: nothing differs.
    const found: Awaited<ReturnType<typeof openingDifferenceToBook>> = job.manifest.prior_activity
      ? await openingDifferenceToBook(supabase,job.company_id,year,
          {opening:job.manifest.effectiveOpeningBalances,closing:snapshot.parsed.closingBalances},input.mappings) : {differences:[]}
    const refusal = openingDifferenceRefusal(approved,found,year.start)
    if (refusal) throw new SIEJobValidationError(refusal)
    if (found.booking === 'offered') {
      const entry = openingDifferenceEntry(found.differences,{fiscalPeriodId:job.fiscal_period_id,start:year.start,filename:input.options.filename,
        voucherSeries:input.options.openingBalanceSeries?.trim().toUpperCase() || defaultOpeningBalanceSeries(new Set(snapshot.sourceSeries))})
      finalEntries.push({...toPrepared(entry,job,finalOrdinals.openingBalance,accountIds),sourceId:'IB_DIFFERENCE'})
      openingBalanceDifference = found.differences
    }
  }
  const adjustment = adjustmentCount && !incremental ? buildSIEMigrationAdjustmentEntry(job.fiscal_period_id,parsed,accountMap,movements,totals.skippedSample,adjustmentCount,
    new Map(totals.resultClosingMovements ?? []),
    job.manifest.class9Movements as Class9Movements | undefined ?? class9MovementsOf(parseSIEFile(await store.source())),
    totals.sourceVouchers && {...totals.sourceVouchers,leftOut:new Map(totals.sourceVouchers.leftOut)}) : null
  if (adjustment?.input) finalEntries.push(toPrepared(adjustment.input,job,finalOrdinals.adjustment,accountIds))
  const finalLines = finalEntries.flatMap(entry => entry.lines)
  assertSIEReportingAccounts(exceptClass9(finalLines.map(line => line.account_number)))
  // An append books a part of the year: what counts is what the year is left with, as its plan said (planSIEAppend).
  const class9Notice = append ? await class9LeftNotice(supabase,job.company_id,job.fiscal_period_id,movements)
    : class9OffZeroNotice(sumOre([...movements,
      ...finalLines.map(line => [line.account_number,line.debit_amount-line.credit_amount] as const)]
      .filter(([account]) => isBasInternalAccount(account)).map(([,amount]) => amount)))
  if (append && totals.entries === 0) {
    throw new SIEJobValidationError(appendNothingNewRefusal(totals.append?.present ?? 0,totals.append?.possibleDuplicatesSkipped ?? 0).message)
  }
  if (input.options.importTransactions && snapshot.parsed.stats.totalVouchers > 0 && !incremental && totals.entries === 0 && !finalEntries.length) {
    throw new SIEJobValidationError('Importen skulle skapa 0 verifikationer. Granska kontokopplingen och filen.')
  }
  let finalChunk = 0
  for (const payload of boundedChunks(finalEntries)) await store.write('save_sie_import_chunk',{
    p_phase:'finalize',p_chunk_no:finalChunk++,p_payload:payload})
  const manifest = {...job.manifest,parserVersion:SIE_JOB_VERSION,mappingVersion:SIE_JOB_VERSION,
    openingBalanceRounding:rounding,
    ...(openingBalanceDifferenceAccount ? {openingBalanceDifferenceAccount} : {}),
    ...(openingBalanceSplitRefused ? {openingBalanceSplitRefused} : {}),
    ...(openingBalanceDifference ? {openingBalanceDifference} : {}),
    migrationAdjustmentAccounts:adjustment?.deltaAccounts ?? 0,
    preparationWarnings:[...(adjustment?.warnings ?? []),...(class9Notice ? [class9Notice] : []),
      ...(totals.partlyBooked ? partlyBookedWarning(totals.partlyBooked) : []),...(snapshot.artifactWarning ? [snapshot.artifactWarning] : [])],finalChunks:finalChunk,
    skippedCounts:totals.skippedCounts,
    preparedEntries:totals.entries,approvedInputHash:hashSIEPayload(input),finalOrdinals,
    ...(append ? {appendCounts:totals.append ?? {present:0,possibleDuplicatesSkipped:0,possibleDuplicatesIncluded:0},
      ...(totals.voucherMonths ? {voucherMonths:totals.voucherMonths} : {})} : {})}
  await store.write('seal_sie_import_preparation',{p_manifest:manifest,p_chunks_total:chunkNo})
  job.manifest = manifest
  return true
}
