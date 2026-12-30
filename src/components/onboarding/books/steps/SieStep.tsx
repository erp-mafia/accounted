'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatCurrency } from '@/lib/utils'
import { SIEJobFailedError, uploadSIEFile, waitForSIEJob } from '@/lib/import/sie-job-client'
import { formatImportFailure } from '@/lib/import/import-failure'
import { jobProgress, type JobPhase } from '../lib/job-progress'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { useCompanySettings } from '@/components/settings/useSettings'
import { BRANCH_PROVIDERS } from '@/lib/onboarding-journey/branch'
import { SIE_FIRST_PROVIDERS } from '@/lib/onboarding-books/reducer'
import { takesNewConnections } from '@/lib/providers/catalog'
import { defaultOpeningBalanceSeries } from '@/lib/import/opening-balance-defaults'
import { resolveOnboardingMappings } from '@/lib/onboarding-books/mappings'
import { obsAccountsOf } from '@/lib/import/sie-preview-mappings'
import { voucherMonthsOfAll } from '@/lib/import/sie-batch'
import { hasSIEFileExtension, lacksFileExtension, SIE_FILE_EXTENSIONS_EN, SIE_FILE_EXTENSIONS_SV } from '@/lib/import/sie-file-extensions'
import type { AccountMapping, ImportPreview, ImportResult, SIEAccount, SIEHeader } from '@/lib/import/types'
import { importRemarks } from '@/lib/onboarding-books/import-remarks'
import { InkText } from '@/components/onboarding/journey/ink'
import { rowMonthsStop, rowMonthsText } from '@/components/import/row-months-text'
import type { TheaterApi } from '../engines/theater-engine'
import { Theater, type TheaterLine, type TheaterModelInput } from '../ui/Theater'
import { Facts, Wait } from '../ui/Verdicts'
import { BooksOnward } from '../ui/BooksOnward'
import { InsightPanel } from '../ui/InsightPanel'
import { CHANGE_LINK_CLASS, OptRow, OptRows, Sentence, Switch } from '../ui/Sentence'
import {
  openProviderWindow, pointWindow, providerAccept, providerConnect, providerImportRegisters, providerSubmitToken, useProviderMessage,
} from '../lib/provider'
import type { BooksCtx } from '../context'
import { noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'

const THEATER_MAX_FILE_BYTES = 8 * 1024 * 1024

interface ParsedFile {
  header: SIEHeader
  stats: { totalAccounts: number; totalVouchers: number; fiscalYearStart: string | null; fiscalYearEnd: string | null }
  accounts: SIEAccount[]
  mappings: AccountMapping[]
  preview: ImportPreview
}

interface FileEntry {
  id: string
  file: File
  status: 'parsing' | 'ready' | 'dup' | 'error'
  parsed?: ParsedFile
  /** Where the upload put the file: parse and execute read it from there. */
  storagePath?: string
  error?: string
  dupImportId?: string
}

type Phase = 'drop' | 'importing' | 'imported'

/** The user left the act mid-import: the files not yet sent stay unsent. */
class ImportStoppedError extends Error {
  constructor() {
    super('import stopped: the user left the act')
    this.name = 'ImportStoppedError'
  }
}
type Reg = null | 'card' | 'connecting' | 'token' | 'running' | 'done' | 'skipped'

function yearsOf(files: FileEntry[]): string[] {
  const set = new Set<string>()
  for (const f of files) for (const y of f.parsed?.header.fiscalYears ?? []) set.add(y.start)
  return Array.from(set)
}

/**
 * Ladda upp SIE-filen: drop one or more SIE 4 files, the file's company inks
 * in, one sentence says what will be read with Ändra behind it, then the theater
 * runs while the server writes, oldest year first. Unmapped accounts are
 * created from the file, no mapping page, no VAT review gate: momskoder
 * for revenue accounts are set on the genomlysning instead. Only a selected
 * SIE-first provider offers its registers afterward; files alone go onward.
 */
export function SieStep({ ctx }: { ctx: BooksCtx }) {
  const t = useTranslations('books')
  const tNotice = useTranslations('import_notices')
  const tImport = useTranslations('import')
  const tExport = useTranslations('import.sie_upload')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { state, dispatch, flags, loadFindings } = ctx
  const { settings } = useCompanySettings()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [files, setFiles] = useState<FileEntry[]>([])
  const [over, setOver] = useState(false)
  const [optsOpen, setOptsOpen] = useState(false)
  const [ibOn, setIbOn] = useState<boolean | null>(null)
  const [namesOn, setNamesOn] = useState(true)
  const [byMonthOn, setByMonthOn] = useState(false)
  // Files whose #ORGNR is not the company's that the user said yes to. By
  // id, so a file added after the yes needs its own.
  const [orgConfirmedIds, setOrgConfirmedIds] = useState<string[]>([])
  const [phase, setPhase] = useState<Phase>('drop')
  const [model, setModel] = useState<TheaterModelInput | null>(null)
  const [shown, setShown] = useState(0)
  const [tick, setTick] = useState(0)
  const [prepared, setPrepared] = useState(0)
  const [jobPhase, setJobPhase] = useState<JobPhase | null>(null)
  const [written, setWritten] = useState(0)
  // How many of the written verifikat are opening balances (one per file that carries one).
  const [openingWritten, setOpeningWritten] = useState(0)
  const [fileIdx, setFileIdx] = useState(0)
  const [created, setCreated] = useState(0)
  const [importError, setImportError] = useState<string | null>(null)
  const [reg, setReg] = useState<Reg>(null)
  const regProvider = state.provider
  const [regShown, setRegShown] = useState(0)
  const [regTick, setRegTick] = useState(0)
  const [regCounts, setRegCounts] = useState<{ customers: number; suppliers: number; invoices: number; linked: number } | null>(null)
  const [regError, setRegError] = useState<string | null>(null)
  const [consentId, setConsentId] = useState<string | null>(null)
  const [tokenA, setTokenA] = useState('')
  const [tokenB, setTokenB] = useState('')
  const apiRef = useRef<TheaterApi | null>(null)
  const timers = useRef<number[]>([])
  const at = useCallback((ms: number, fn: () => void) => { timers.current.push(window.setTimeout(fn, ms)) }, [])
  useEffect(() => {
    const list = timers.current
    return () => list.forEach((id) => window.clearTimeout(id))
  }, [])
  // The register job is followed while this step is on screen: leaving it
  // ends the polling (the job runs on, and the Import page shows it).
  const onScreen = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    onScreen.current = controller
    return () => controller.abort()
  }, [])

  const provName = useMemo(() => BRANCH_PROVIDERS.find((p) => p.id === regProvider)?.name ?? null, [regProvider])
  const sieFirst = SIE_FIRST_PROVIDERS.has(state.provider ?? '')
  const fileOnly = !takesNewConnections(state.provider ?? '')

  /* ── parse ───────────────────────────────────────────────────────── */
  const parseOne = useCallback(async (file: File, id: string) => {
    // The file goes to storage first and the server reads it by path, as on
    // the Import page: posted as the request body, a file over the hosting
    // gateway's 4.5 MB limit was refused before it reached the parse and the
    // step said the server could not be reached.
    let storagePath: string
    try {
      storagePath = await uploadSIEFile(file)
    } catch (err) {
      const error = err instanceof TypeError ? t('sie_network') : getErrorMessage(err, { locale })
      setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: 'error', error } : f)))
      return
    }
    const fd = new FormData()
    fd.append('storagePath', storagePath)
    fd.append('filename', file.name)
    try {
      const res = await fetch('/api/import/sie/parse', { method: 'POST', body: fd })
      const data = await res.json()
      if (!res.ok) {
        const code = data?.error?.code as string | undefined
        const message = getErrorMessage(data)
        const importId = data?.error?.details?.importId as string | undefined
        setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: code === 'SIE_DUPLICATE_FILE' || code === 'SIE_DUPLICATE_PERIOD' ? 'dup' : 'error', error: message, dupImportId: importId } : f)))
        return
      }
      const parsed: ParsedFile = { header: data.parsed.header, stats: data.parsed.stats, accounts: data.parsed.accounts, mappings: data.mappings, preview: data.preview }
      setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: 'ready', parsed, storagePath } : f)))
    } catch {
      setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: 'error', error: t('sie_network') } : f)))
    }
  }, [t, locale])

  // The name rule is the one every SIE surface applies (sie-file-extensions.ts):
  // a file outside it gets its row and the reason at once instead of a parse
  // round trip, and a file saved without any extension is told to be renamed.
  function addFiles(list: FileList | File[]) {
    const extensions = locale === 'en' ? SIE_FILE_EXTENSIONS_EN : SIE_FILE_EXTENSIONS_SV
    const entries: FileEntry[] = Array.from(list).map((file) => (hasSIEFileExtension(file.name)
      ? { id: crypto.randomUUID(), file, status: 'parsing' }
      : { id: crypto.randomUUID(), file, status: 'error', error: t(lacksFileExtension(file.name) ? 'sie_no_extension' : 'sie_wrong_type', { extensions }) }))
    if (entries.length === 0) return
    setFiles((prev) => [...prev, ...entries])
    entries.forEach(({ file, id, status }) => { if (status === 'parsing') void parseOne(file, id) })
  }

  async function replaceDup(id: string) {
    const f = files.find((entry) => entry.id === id)
    if (!f?.dupImportId) return
    setFiles((prev) => prev.map((x) => (x.id === id ? { ...x, status: 'parsing', error: undefined } : x)))
    try {
      const res = await fetch(`/api/import/sie/${f.dupImportId}/replace`, { method: 'POST' })
      if (!res.ok) throw new Error(getErrorMessage(await res.json().catch(() => ({}))))
      await parseOne(f.file, id)
    } catch (err) {
      setFiles((prev) => prev.map((x) => (x.id === id ? { ...x, status: 'error', error: getErrorMessage(err, { locale }) } : x)))
    }
  }

  const ready = useMemo(() => files.filter((f) => f.status === 'ready' && f.parsed), [files])
  const ordered = useMemo(() => [...ready].sort((a, b) => (a.parsed!.stats.fiscalYearStart ?? '').localeCompare(b.parsed!.stats.fiscalYearStart ?? '')), [ready])
  const parsing = files.some((f) => f.status === 'parsing')
  const company = ready[0]?.parsed?.header.companyName ?? null
  const nYears = yearsOf(ready).length || ready.length
  const totalVouchers = ready.reduce((s, f) => s + (f.parsed?.stats.totalVouchers ?? 0), 0)
  const totalAccounts = ready.reduce((s, f) => s + (f.parsed?.stats.totalAccounts ?? 0), 0)
  // Accounts to create (1000-8999 numbers the chart lacks) and accounts no
  // chart can hold, across every file. The second kind is never created or
  // mapped onto itself: the job refused that target (#3312).
  const { unmapped, unresolved } = useMemo(() => {
    const create = new Map<string, SIEAccount>()
    const blocked = new Set<string>()
    for (const f of ready) {
      const resolved = resolveOnboardingMappings(f.parsed!.mappings, f.parsed!.accounts)
      for (const account of resolved.create) if (!create.has(account.number)) create.set(account.number, account)
      for (const number of resolved.unresolved) blocked.add(number)
    }
    return { unmapped: [...create.values()], unresolved: [...blocked].sort() }
  }, [ready])
  // Class 9 accounts with amounts are routed to 2999 OBS-konto by the parse
  // route (sie-preview-mappings.ts); this flow has no mapping page, so say so.
  const obsAccounts = useMemo(() => obsAccountsOf(ready.flatMap((f) => f.parsed!.mappings)), [ready])
  // Another organisation's file: the server refuses it without a yes
  // (submitSIEJob), so the import waits for the checkbox below.
  const orgMismatched = useMemo(() => ready.filter((f) => f.parsed!.preview.orgNumberMismatch === true), [ready])
  const orgConfirmed = orgMismatched.every((f) => orgConfirmedIds.includes(f.id))
  const hasIb = ready.some((f) => (f.parsed?.preview.openingBalanceTotal ?? 0) > 0)
  const ib = ibOn ?? hasIb
  const ibAmount = ready.reduce((s, f) => s + (f.parsed?.preview.openingBalanceTotal ?? 0), 0)
  // Rows dated in another month than their verifikat, and whether they are booked there: a choice when some of them can be.
  const rowMonths = useMemo(() => voucherMonthsOfAll(ready.map((f) => f.parsed!.preview)), [ready])
  const byMonth = byMonthOn && !!rowMonths?.movable
  const toWrite = totalVouchers + (byMonth ? rowMonths!.added : 0)

  const facts = useMemo(() => {
    if (ready.length === 0) return []
    const list: { text: string; warn?: boolean }[] = []
    // The sentence under the file says the years and the verifikat once;
    // here stand whose file it is and what the sentence does not say.
    if (company) list.push({ text: company })
    if (unmapped.length > 0) list.push({ text: t('fact_accounts_new', { count: totalAccounts, created: unmapped.length }) })
    if (obsAccounts.length > 0) list.push({ text: t('fact_obs_to_2999', { accounts: obsAccounts.join(', ') }) })
    if (unresolved.length > 0) list.push({ text: t('accounts_outside_bas', { count: unresolved.length, accounts: unresolved.join(', ') }), warn: true })
    if (rowMonths) {
      const stop = rowMonthsStop(tImport, rowMonths, byMonth)
      const text = rowMonthsText(tImport, rowMonths, byMonth)
      if (stop) list.push({ text: stop, warn: true })
      if (text) list.push({ text })
    }
    const fileOrgs = new Set<string>()
    for (const f of orgMismatched) {
      const fileOrg = f.parsed!.preview.orgNumber ?? '?'
      if (fileOrgs.has(fileOrg)) continue
      fileOrgs.add(fileOrg)
      list.push({ text: tNotice('sie_org_mismatch', { fileOrg, companyOrg: f.parsed!.preview.companyOrgNumber ?? '?' }), warn: true })
    }
    return list
  }, [ready.length, company, totalAccounts, unmapped.length, obsAccounts, unresolved, rowMonths, byMonth, orgMismatched, t, tNotice, tImport])

  /* ── import ──────────────────────────────────────────────────────── */
  const lines: TheaterLine[] = [
    { title: t('th_read', { company: company ?? '' }), sub: t('fact_years', { count: nYears }), tone: 'ok' },
    { title: t('th_map'), sub: unmapped.length ? t('th_map_sub_new', { count: totalAccounts, created: created || unmapped.length }) : t('th_map_sub_known', { count: totalAccounts }) },
    { title: t('th_write'), sub: jobPhase === 'preparing' ? t('th_write_preparing', { total: toWrite.toLocaleString('sv-SE') }) : jobPhase === 'checking' ? t('th_write_checking') : t('progress_written', { count: tick.toLocaleString('sv-SE') }) },
    { title: t('th_parties'), sub: model ? t('th_parties_sub', { count: model.counterparties.length }) : '' },
    { title: t('th_balance'), sub: importError ?? t('th_balance_sub'), tone: importError ? 'err' : 'ok' },
  ]

  async function buildModel(file: File) {
    if (file.size > THEATER_MAX_FILE_BYTES) return null
    try {
      const [{ parseSIEFile, detectEncoding, decodeBuffer }, { buildTheaterModel }] = await Promise.all([
        import('@/lib/import/sie-parser'),
        import('@/lib/import/theater-model'),
      ])
      const buffer = await file.arrayBuffer()
      const parsed = parseSIEFile(decodeBuffer(buffer, detectEncoding(buffer)))
      const m = buildTheaterModel(parsed)
      return {
        company: m.companyName || company || '',
        accounts: m.accounts.map((a) => ({ number: a.number, name: a.name, weight: a.weight })),
        counterparties: m.counterparties.map((c) => ({ name: c.name, account: c.account, weight: c.weight })),
      } satisfies TheaterModelInput
    } catch {
      // no model: the theater runs on an empty one (see runImport)
      return null
    }
  }

  async function runImport() {
    if (ordered.length === 0 || parsing) return
    setPhase('importing')
    setImportError(null)
    setTick(0)
    setWritten(0)
    setOpeningWritten(0)
    setPrepared(0)
    setReg(null)
    setJobPhase('preparing')
    setOptsOpen(false)
    dispatch({ type: 'SET_WORKING', working: true })
    const m = (await buildModel(ordered[0].file)) ?? { company: company ?? '', accounts: [], counterparties: [] }
    setModel(m)
    at(300, () => setShown(1))
    at(1400, () => { setShown(2); apiRef.current?.spawnAccounts() })
    const voucherSeries = settings?.default_voucher_series || 'A'
    try {
      // Nothing is written for a file with an account no chart can hold.
      if (unresolved.length > 0) {
        throw new Error(t('accounts_outside_bas', { count: unresolved.length, accounts: unresolved.join(', ') }))
      }
      // Unmapped accounts get created from the file; the mapping then points them at themselves.
      if (unmapped.length > 0) {
        const res = await fetch('/api/import/sie/create-accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accounts: unmapped }),
        })
        if (!res.ok) throw new Error(getErrorMessage(await res.json().catch(() => ({}))))
        setCreated(unmapped.length)
        void invalidateReferenceData('ref:accounts')
      }
      await new Promise((r) => at(2400, () => r(null)))
      setShown(3)
      // Runs for as long as the job does; the count is held at what the
      // worker has actually written (setFeedCap), see ProviderStep.
      apiRef.current?.feedVouchers(15 * 60_000, Math.max(1, toWrite))
      apiRef.current?.setFeedCap(0)
      setJobPhase('preparing')
      let writtenSoFar = 0
      const importedAccounts: string[] = []
      for (let i = 0; i < ordered.length; i++) {
        // The file already sent finishes on the server; the next one is not
        // started once the user has left the act (lib/onboarding-books/skip).
        if (ctx.isLeaving()) throw new ImportStoppedError()
        setFileIdx(i)
        setPrepared(0)
        setJobPhase('preparing')
        const f = ordered[i]
        const p = f.parsed!
        const mappings = resolveOnboardingMappings(p.mappings, p.accounts).mappings
        const fd = new FormData()
        fd.append('storagePath', f.storagePath!)
        fd.append('filename', f.file.name)
        fd.append('mappings', JSON.stringify(mappings))
        fd.append('options', JSON.stringify({
          createFiscalPeriod: true,
          importOpeningBalances: ib,
          importTransactions: true,
          updateAccountNames: namesOn,
          ...(byMonth ? { splitVouchersByMonth: true } : {}),
          voucherSeries,
          openingBalanceSeries: defaultOpeningBalanceSeries([...(p.preview.voucherSeriesInFile ?? []), voucherSeries]),
          markImportedNoDocRequired: true,
          ...(p.preview.orgNumberMismatch && orgConfirmedIds.includes(f.id) ? { confirmOrgNumberMismatch: true } : {}),
        }))
        const res = await fetch('/api/import/sie/execute', { method: 'POST', body: fd })
        const data = await res.json().catch(() => ({}))
        // SIE import backbone (2026-09-11): execute admits a durable job and
        // answers 202 with its id; wait for the worker's terminal state. A
        // failed or paused job throws with the job's own message.
        const jobId = res.status === 202 ? (data?.data?.importId as string | undefined) : undefined
        const result = (jobId
          ? await waitForSIEJob(jobId, (job) => {
              const { written, phase } = jobProgress(job)
              setJobPhase(phase)
              setPrepared(job.prepared_through ?? 0)
              setTick(writtenSoFar + written)
              apiRef.current?.setFeedCap(Math.min(toWrite, writtenSoFar + written))
            })
          : (res.ok ? data.result : data?.error?.details?.result)) as Partial<ImportResult> | undefined
        // A company switch in another tab stopped the import before it
        // started: the tab guard checks which company is active.
        if (!res.ok) noteActiveCompanyChanged(data?.error?.code)
        if (!res.ok && !result) throw new Error(getErrorMessage(data))
        if (!result?.success) throw new Error(result?.errors?.length ? result.errors.join(' ') : getErrorMessage(data))
        writtenSoFar += result.journalEntriesCreated ?? 0
        setWritten(writtenSoFar)
        if (result.openingBalanceEntryId) setOpeningWritten((count) => count + 1)
        setTick(writtenSoFar)
        dispatch({ type: 'IMPORT_REMARKS', remarks: importRemarks(result) })
        for (const a of p.accounts) importedAccounts.push(a.number)
        void invalidateReferenceData(['ref:accounts', 'ref:fiscal-periods'])
      }
      setJobPhase(null)
      apiRef.current?.pulse()
      setTick(writtenSoFar)
      setShown(4)
      apiRef.current?.spawnCounterparties()
      await new Promise((r) => at(1300, () => r(null)))
      setShown(5)
      apiRef.current?.settle()
      dispatch({ type: 'IMPORTED', accounts: importedAccounts })
      void loadFindings()
      await new Promise((r) => at(900, () => r(null)))
      setPhase('imported')
      dispatch({ type: 'SET_WORKING', working: false })
      setReg(sieFirst ? 'card' : 'skipped')
    } catch (err) {
      // A job that ended failed or paused carries its own reason and import
      // reference (SIEJobFailedError): shown as formatted, like ProviderStep does.
      // Through getErrorMessage any reason not phrased in Swedish became
      // "Något gick fel. Försök igen.", which hid why the year stopped and
      // that a paused job is continued or undone under Importhistorik (crm#1653).
      setImportError(err instanceof ImportStoppedError ? t('progress_failed')
        : err instanceof SIEJobFailedError ? formatImportFailure(err.failure) : getErrorMessage(err, { locale }))
      setJobPhase(null)
      setShown(5)
      apiRef.current?.settle()
      setPhase('imported')
      dispatch({ type: 'SET_WORKING', working: false })
    }
  }

  /* ── registers: kunder, leverantörer, fakturor from the old system ── */
  const regLines: TheaterLine[] = [
    { title: t('reg_login', { provider: provName ?? t('reg_source') }), sub: t('reg_connected'), tone: 'ok' },
    { title: t('reg_customers'), sub: regCounts ? t('reg_count', { count: regCounts.customers }) : '' },
    { title: t('reg_suppliers'), sub: regCounts ? t('reg_count', { count: regCounts.suppliers }) : '' },
    { title: t('reg_invoices'), sub: regCounts ? t('reg_invoices_sub', { tick: regTick, total: regCounts.invoices }) : '' },
    { title: t('reg_link'), sub: regError ?? (regCounts ? t('reg_link_sub', { count: regCounts.linked }) : ''), tone: regError ? 'err' : 'ok' },
  ]

  const runRegisters = useCallback(async (cId: string) => {
    setReg('running')
    setRegError(null)
    setRegShown(1)
    dispatch({ type: 'SET_WORKING', working: true })
    try {
      // The registers go through the background import, as on the provider
      // step: /migrate refuses them (crm#1436).
      const results = await providerImportRegisters(cId, ['customers', 'suppliers', 'salesInvoices', 'supplierInvoices'], (imported, total) => {
        const progress = total > 0 ? (imported / total) * 100 : 0
        setRegShown(progress < 20 ? 2 : progress < 40 ? 3 : progress < 90 ? 4 : 5)
      }, onScreen.current?.signal)
      const counts = {
        customers: results.customers?.imported ?? 0,
        suppliers: results.suppliers?.imported ?? 0,
        invoices: (results.salesInvoices?.imported ?? 0) + (results.supplierInvoices?.imported ?? 0),
        linked: (results.salesInvoices?.imported ?? 0) + (results.supplierInvoices?.imported ?? 0),
      }
      setRegCounts(counts)
      setRegShown(4)
      await new Promise<void>((resolve) => {
        const api = apiRef.current
        if (!api || counts.invoices === 0) { setRegTick(counts.invoices); resolve(); return }
        api.registerStage({
          source: provName ?? t('reg_source'),
          ms: Math.min(6000, Math.max(2200, counts.invoices * 25)),
          invoices: [['1510', results.salesInvoices?.imported ?? 0], ['2440', results.supplierInvoices?.imported ?? 0]],
          onProgress: (r) => { setRegTick(r.matched + r.review); if (r.done) resolve() },
        })
        at(8000, () => resolve())
      })
      setRegShown(5)
      if (results.stepErrors?.length) setRegError(results.stepErrors.map((e) => getErrorMessage(e, { locale })).join(' '))
      await providerAccept(cId)
      setReg('done')
      void loadFindings()
    } catch (err) {
      setRegError(getErrorMessage(err, { locale }))
      setRegShown(5)
      setReg('done')
    } finally {
      dispatch({ type: 'SET_WORKING', working: false })
    }
  }, [at, dispatch, loadFindings, locale, provName, t])

  // Only this step's own registers login counts: a popup left open by the
  // provider step must not start a registers migration here.
  const popupRef = useProviderMessage(
    (cId) => { if (reg !== 'connecting') return; setConsentId(cId); void runRegisters(cId) },
    (reason) => { if (reg !== 'connecting') return; setRegError(getErrorMessage(reason, { locale })); setReg('card') },
  )

  async function connectRegisters(providerId: string) {
    setRegError(null)
    setReg('connecting')
    const popup = openProviderWindow()
    popupRef.current = popup
    try {
      const r = await providerConnect(providerId)
      setConsentId(r.consentId)
      if (r.alreadyConnected) { popup?.close(); void runRegisters(r.consentId); return }
      if (r.authType === 'oauth' && r.authUrl) { pointWindow(popup, r.authUrl); return }
      popup?.close()
      setReg('token')
    } catch (err) {
      popup?.close()
      setRegError(getErrorMessage(err, { locale }))
      setReg('card')
    }
  }

  async function submitToken() {
    if (!consentId || !regProvider) return
    setReg('connecting')
    try {
      await providerSubmitToken(consentId, regProvider, tokenA, tokenB)
      void runRegisters(consentId)
    } catch (err) {
      setRegError(getErrorMessage(err, { locale }))
      setReg('token')
    }
  }

  /* ── render ──────────────────────────────────────────────────────── */
  function onDrop(e: DragEvent) {
    e.preventDefault()
    setOver(false)
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files)
  }

  const showDrop = phase === 'drop'
  const regBusy = reg === 'running'
  const canContinue = phase === 'imported' && !importError && (reg === 'done' || reg === 'skipped')
  // The sources arrangement: once the books are in, the step says so and its
  // one way on stands right under the title, over the theater, in view
  // without scrolling. The stage gives the height back (books.css, .is-done).
  const doneView = flags.sourcesFlow === true && canContinue

  return (
    <div className={doneView ? 'bks-host is-done' : 'bks-host'}>
      <div className="jny-qstep" style={{ textAlign: 'center' }}>
        <h1 className="jny-qtitle"><InkText text={doneView ? t('sie_done_title') : t('sie_title')} /></h1>
        {doneView ? (
          <BooksOnward ctx={ctx} bringIntoView />
        ) : (
          <p className="jny-qsub">
            {fileOnly ? tExport('file_only', { provider: provName ?? '' }) : sieFirst ? t('sie_sub_first', { provider: provName ?? '' }) : t('sie_sub')}
          </p>
        )}
        {/* Where the file is in the old system, as the import page says it. */}
        {showDrop && state.provider === 'visma' ? <p className="jny-qsub">{tExport('help_visma')}</p> : null}
        {showDrop && state.provider === 'bokio' ? <p className="jny-qsub">{tExport('help_bokio')}</p> : null}
        {showDrop && state.provider === 'bjornlunden' ? (
          <p className="jny-qsub">
            {tExport('help_bl_administration')}
            <br />
            {tExport('help_lundify')}
          </p>
        ) : null}
      </div>

      {showDrop ? (
        <>
          {/* No accept attribute, as in SIEUploadStep: Safari greys out unregistered extensions like .se/.sie/.si and files without one, so addFiles filters with a visible reason instead. */}
          <input ref={inputRef} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }} />
          {files.length === 0 ? (
            <button
              type="button"
              className={`drop1${over ? ' is-over' : ''}`}
              onClick={() => inputRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setOver(true) }}
              onDragLeave={() => setOver(false)}
              onDrop={onDrop}
            >
              <p className="big">{t('sie_drop_title')}</p>
              <p className="s">{t('sie_drop_sub')}</p>
            </button>
          ) : (
            <div className="drop1 is-file" onDragOver={(e) => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={onDrop}>
              {files.map((f) => (
                <p key={f.id} className="file">
                  {f.file.name}
                  {f.status === 'parsing' ? <span className="bks-f" style={{ marginLeft: 8, color: 'hsl(var(--muted-foreground))' }}>{t('sie_reading')}</span> : null}
                  {f.status === 'dup' ? (
                    <span className="bks-f is-warn" style={{ marginLeft: 8 }}>
                      {f.error}{' '}
                      {f.dupImportId ? <Button variant="link" className={CHANGE_LINK_CLASS} onClick={() => void replaceDup(f.id)}>{t('sie_replace')}</Button> : null}
                    </span>
                  ) : null}
                  {f.status === 'error' ? <span className="bks-f is-warn" style={{ marginLeft: 8 }}>{f.error}</span> : null}
                </p>
              ))}
              {facts.length ? <Facts facts={facts} /> : null}
            </div>
          )}
          {ready.length > 0 ? (
            <>
              <Sentence open={optsOpen} onToggle={() => setOptsOpen((v) => !v)} changeLabel={t('change')} closeLabel={t('close')}>
                {t.rich('sie_sentence', { years: nYears, count: totalVouchers.toLocaleString('sv-SE'), ib: ib ? 'yes' : 'no', b: (c) => <b>{c}</b> })}
              </Sentence>
              {optsOpen ? (
                <OptRows>
                  <OptRow
                    name={t('opt_ib')}
                    desc={hasIb ? t('opt_ib_desc', { amount: formatCurrency(ibAmount) }) : t('opt_ib_none')}
                    off={!ib}
                    locked={!hasIb}
                    control={<Switch on={ib} onToggle={() => setIbOn(!ib)} label={t('opt_ib')} locked={!hasIb} />}
                  />
                  <OptRow
                    name={t('opt_names')}
                    desc={t('opt_names_desc')}
                    off={!namesOn}
                    control={<Switch on={namesOn} onToggle={() => setNamesOn((v) => !v)} label={t('opt_names')} />}
                  />
                  {rowMonths?.movable ? (
                    <OptRow
                      name={tImport('rows_by_month')}
                      desc={tImport('rows_by_month_help_when')}
                      off={!byMonth}
                      control={<Switch on={byMonth} onToggle={() => setByMonthOn((v) => !v)} label={tImport('rows_by_month')} />}
                    />
                  ) : null}
                </OptRows>
              ) : null}
              {orgMismatched.length > 0 ? (
                <div className="flex items-start justify-center gap-2" style={{ marginTop: 12 }}>
                  <Checkbox
                    id="sie-confirm-org-number"
                    className="mt-0.5"
                    checked={orgConfirmed}
                    onCheckedChange={(checked) => setOrgConfirmedIds(checked === true ? orgMismatched.map((f) => f.id) : [])}
                  />
                  <label htmlFor="sie-confirm-org-number" className="text-[13px] leading-5">{tNotice('sie_org_mismatch_confirm')}</label>
                </div>
              ) : null}
            </>
          ) : null}
          <div className="jny-qactions">
            {files.length > 0 ? (
              <>
                <Button variant="ghost" className="text-muted-foreground" onClick={() => { setFiles([]); setByMonthOn(false); setOptsOpen(false) }}>{t('sie_other_file')}</Button>
                <Button variant="ghost" className="text-muted-foreground" onClick={() => inputRef.current?.click()}>{t('sie_add_file')}</Button>
              </>
            ) : flags.hasBanking && !ctx.findings?.bank.connected ? (
              // The file is not at hand: the bank need not wait for it, and the act comes back here after.
              <Button variant="ghost" className="text-muted-foreground" onClick={() => dispatch({ type: 'BANK_FIRST', flags })}>{t('bank_first')}</Button>
            ) : null}
            {ready.length > 0 && !parsing ? (
              <Button size="lg" disabled={!orgConfirmed} onClick={() => void runImport()}>{t('sie_import', { count: nYears })}</Button>
            ) : null}
          </div>
        </>
      ) : null}

      {phase !== 'drop' ? (
        <Theater
          model={model}
          lines={regBusy || reg === 'done' ? regLines : lines}
          shown={regBusy || reg === 'done' ? regShown : shown}
          settled={phase === 'imported' && !regBusy}
          hold={phase === 'importing' ? t('sie_hold_open') : null}
          progress={regBusy || reg === 'done' ? undefined : {
            phase: importError ? 'failed' : phase === 'imported' ? 'complete' : jobPhase ?? 'checking',
            written: tick,
            opening: openingWritten,
            total: toWrite,
            prepared,
            file: { current: fileIdx + 1, total: ordered.length },
          }}
          onApi={(api) => { apiRef.current = api }}
        />
      ) : null}
      {phase === 'imported' && !importError && sieFirst && reg === 'card' ? (
        <div className="reg" style={{ marginTop: 18 }}>
          <button type="button" className="drop1" onClick={() => state.provider && void connectRegisters(state.provider)}>
            <p className="big">{t('reg_card_title', { provider: provName ?? '' })}</p>
            <p className="s">{t('reg_card_sub')}</p>
          </button>
          {regError ? <p className="bks-err">{regError}</p> : null}
          <div className="jny-qactions"><Button variant="ghost" className="text-muted-foreground" onClick={() => setReg('skipped')}>{t('reg_skip')}</Button></div>
        </div>
      ) : null}
      {reg === 'connecting' ? <Wait text={t('reg_connecting', { provider: provName ?? '' })} height={96} /> : null}
      {reg === 'token' ? (
        <div className="tokfields">
          <input type="text" value={tokenB} onChange={(e) => setTokenB(e.target.value)} placeholder={t('tok_company', { provider: provName ?? '' })} />
          <input type="password" value={tokenA} onChange={(e) => setTokenA(e.target.value)} placeholder={t('tok_token', { provider: provName ?? '' })} autoComplete="off" />
          {regError ? <p className="bks-err">{regError}</p> : null}
          <div className="jny-qactions" style={{ marginTop: 12 }}>
            <Button variant="ghost" className="text-muted-foreground" onClick={() => setReg('card')}>‹ {t('back')}</Button>
            <Button size="lg" disabled={!tokenA} onClick={() => void submitToken()}>{t('tok_connect')}</Button>
          </div>
        </div>
      ) : null}

      {canContinue ? (
        <div style={{ marginTop: 22 }}>
          <InsightPanel ctx={ctx} base={300} summary />
        </div>
      ) : null}

      {phase === 'imported' && !doneView ? (
        <div className="jny-qactions">
          {canContinue ? (
            <Button size="lg" onClick={() => dispatch({ type: 'AFTER_BOOKS', flags })}>
              {flags.hasBanking ? t('to_bank') : flags.hasSkatteverket ? t('to_skv') : t('to_done')}
            </Button>
          ) : null}
          {importError ? (
            <>
              <Button variant="ghost" className="text-muted-foreground" onClick={() => { setPhase('drop'); setFiles([]); setByMonthOn(false); setModel(null); setShown(0); setTick(0); setImportError(null) }}>{t('sie_other_file')}</Button>
              {written > 0 ? (
                <Button size="lg" onClick={() => { dispatch({ type: 'IMPORTED' }); dispatch({ type: 'TO_INSIGHT' }) }}>{t('to_insight')}</Button>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
