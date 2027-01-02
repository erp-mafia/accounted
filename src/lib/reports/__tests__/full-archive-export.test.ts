/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import JSZip from 'jszip'
import {
  generateFullArchive,
  streamFullArchive,
  streamBaseDataArchive,
  estimateArchiveSize,
  MASTER_DATA_DUMP_TABLES,
} from '../full-archive-export'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { ArchiveTooLargeError, collectBytes } from '../archive-folder'
import { getAuditLog } from '@/lib/core/audit/audit-service'
import { listAttachmentRowsInRange } from '@/lib/reconciliation/attachments-store'
import { dbError } from '@/lib/errors/db-error'
import { PAY_CHANGE_WITHHELD, READING_WITHHELD } from '../logged-pay'
import { generateTrialBalance } from '../trial-balance'
import { balanceSheetFromTrialBalance } from '../balance-sheet'
import { generateSIEExport } from '../sie-export'
import { generateJournalRegister } from '../journal-register'
import { generateSystemdokumentation } from '../systemdokumentation'
import { generateBokslutsbilagor } from '../bokslutsbilagor'
import { calculateVatDeclaration, vatRutaContributions } from '../vat-declaration'
import type { AuditLogEntry } from '@/types'
import { createPagedMockSupabase, manyRows } from '@/tests/helpers'

vi.mock('../sie-export', () => ({
  generateSIEExport: vi.fn().mockResolvedValue('#FLAGGA 0\n#PROGRAM "ERPBase"'),
}))

vi.mock('../trial-balance', () => ({
  generateTrialBalance: vi.fn().mockResolvedValue({
    rows: [], totalDebit: 0, totalCredit: 0, isBalanced: true,
  }),
}))

vi.mock('../income-statement', () => ({
  generateIncomeStatement: vi.fn().mockResolvedValue({
    revenue_sections: [], total_revenue: 0,
    expense_sections: [], total_expenses: 0,
    financial_sections: [], total_financial: 0,
    net_result: 0, period: { start: '2024-01-01', end: '2024-12-31' },
  }),
}))

vi.mock('../balance-sheet', () => ({
  balanceSheetFromTrialBalance: vi.fn().mockResolvedValue({
    asset_sections: [], equity_liability_sections: [],
    total_assets: 0, total_equity_liabilities: 0,
    period: { start: '2024-01-01', end: '2024-12-31' },
  }),
}))

vi.mock('../general-ledger', () => ({
  generateGeneralLedger: vi.fn().mockResolvedValue({
    accounts: [], period: { start: '2024-01-01', end: '2024-12-31' },
  }),
}))

vi.mock('../journal-register', () => ({
  generateJournalRegister: vi.fn().mockResolvedValue({
    entries: [], total_entries: 0, total_debit: 0, total_credit: 0,
    period: { start: '2024-01-01', end: '2024-12-31' },
  }),
}))

// The bilagor step reads account_reconciliation_attachments through the
// store; an empty list keeps the queued-mock order of these tests intact.
// The pärm step runs the reconciliation and checklist readers; a null report
// keeps the queued-mock order of these tests intact.
vi.mock('../bokslutsbilagor', () => ({
  generateBokslutsbilagor: vi.fn().mockResolvedValue(null),
}))
// The per-period systemdokumentation snapshot: null keeps the queued-mock
// order intact; one test below returns a report and checks the files.
vi.mock('../systemdokumentation', () => ({
  generateSystemdokumentation: vi.fn().mockResolvedValue(null),
}))
vi.mock('../systemdokumentation-pdf-template', () => ({ SystemdokumentationPDF: () => null }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: vi.fn().mockResolvedValue(Buffer.from('%PDF-1.4 stub')) }))
vi.mock('@/lib/reconciliation/attachments-store', () => ({
  listAttachmentRowsInRange: vi.fn().mockResolvedValue([]),
}))
// The real ruta projection stays: revision/kontoplan.csv reads it. It is a
// spy so a test can make the CSV fail.
vi.mock('../vat-declaration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../vat-declaration')>()
  return {
    ...actual,
    vatRutaContributions: vi.fn(actual.vatRutaContributions),
    calculateVatDeclaration: vi.fn().mockResolvedValue({
      period: { type: 'yearly', year: 2024, period: 1, start: '2024-01-01', end: '2024-12-31' },
      rutor: {
        ruta05: 0, ruta06: 0, ruta07: 0,
        ruta10: 0, ruta11: 0, ruta12: 0,
        ruta39: 0, ruta40: 0, ruta48: 0, ruta49: 0,
      },
      invoiceCount: 0, transactionCount: 0,
      breakdown: {
        invoices: { ruta05: 0, ruta06: 0, ruta07: 0, ruta10: 0, ruta11: 0, ruta12: 0, ruta39: 0, ruta40: 0, base25: 0, base12: 0, base6: 0 },
        transactions: { ruta48: 0 },
        receipts: { ruta48: 0 },
      },
    }),
  }
})

const logRecords = vi.hoisted(() => [] as { level: string; msg: string; [key: string]: unknown }[])
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base = {}) => actual.createTestLogger(module, logRecords as never, base),
  }
})

vi.mock('@/lib/core/audit/audit-service', () => ({
  getAuditLog: vi.fn().mockResolvedValue({ data: [], count: 0 }),
}))

const mockGetAuditLog = vi.mocked(getAuditLog)

function installArchiveReadLease(supabase: { rpc: Mock<(...args: any[]) => any> }) {
  const queuedRpc = supabase.rpc.getMockImplementation()!
  supabase.rpc.mockImplementation((name: string, ...args: unknown[]) => {
    if (name === 'acquire_sie_period_read') return Promise.resolve({ data: 'archive-lease', error: null })
    if (name === 'finish_sie_period_read') return Promise.resolve({ data: null, error: null })
    return queuedRpc(name, ...args)
  })
}

const COMPANY_ROW = {
  company_name: 'Test AB',
  org_number: '5566778899',
  moms_period: 'quarterly',
}

const PERIOD_2024 = {
  id: 'period-2024',
  period_start: '2024-01-01',
  period_end: '2024-12-31',
  opening_balance_entry_id: null,
}

const PERIOD_2023 = {
  id: 'period-2023',
  period_start: '2023-01-01',
  period_end: '2023-12-31',
  opening_balance_entry_id: null,
}

/**
 * Queue one mock response per query writeMasterData issues, in order.
 *
 * Direct tables issue a single query; via-tables issue a parent-id query and,
 * only when parents exist, one chunked child query. Tables not named in
 * `opts` come back empty.
 */
function buildMasterDataQueue(opts: {
  direct?: Record<string, unknown[]>
  via?: Record<string, { parents: unknown[]; children: unknown[] }>
}): { data: unknown }[] {
  return MASTER_DATA_DUMP_TABLES.flatMap((t): { data: unknown }[] => {
    if (t.via) {
      const spec = opts.via?.[t.name]
      if (!spec || spec.parents.length === 0) return [{ data: [] }]
      return [{ data: spec.parents }, { data: spec.children }]
    }
    return [{ data: opts.direct?.[t.name] ?? [] }]
  })
}

describe('generateFullArchive', () => {
  let supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']
  let enqueueMany: ReturnType<typeof createQueuedMockSupabase>['enqueueMany']
  let findCall: ReturnType<typeof createQueuedMockSupabase>['findCall']
  let findCalls: ReturnType<typeof createQueuedMockSupabase>['findCalls']

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAuditLog.mockResolvedValue({ data: [], count: 0 })
    const mock = createQueuedMockSupabase()
    supabase = mock.supabase
    installArchiveReadLease(supabase)
    enqueueMany = mock.enqueueMany
    findCall = mock.findCall
    findCalls = mock.findCalls
  })

  it('refuses an archive before reading anything while an import hold exists', async () => {
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '55000', message: 'SIE_IMPORT_HOLD' } })
    await expect(generateFullArchive(supabase as any, 'company-1', { scope: 'all' })).rejects.toMatchObject({ code: 'SIE_IMPORT_UNFINISHED' })
    expect(supabase.from).not.toHaveBeenCalled()
    expect(generateTrialBalance).not.toHaveBeenCalled()
  })

  it('keeps the outer lease through every financial report and discards an expired archive', async () => {
    enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
    const readTrialBalance = vi.mocked(generateTrialBalance).getMockImplementation()!
    vi.mocked(generateTrialBalance).mockImplementationOnce(async (...args) => {
      expect(supabase.rpc).toHaveBeenCalledWith('acquire_sie_period_read', { p_company_id: 'company-1', p_purpose: 'report_export' })
      expect(supabase.rpc.mock.calls.some(([name]) => name === 'finish_sie_period_read')).toBe(false)
      return readTrialBalance(...args)
    })
    const rpc = supabase.rpc.getMockImplementation()!
    supabase.rpc.mockImplementation((name: string, args: Record<string, unknown>) =>
      name === 'finish_sie_period_read' && args.p_require_valid
        ? Promise.resolve({ data: null, error: { message: 'SIE_READ_LEASE_EXPIRED' } }) : rpc(name, args))
    await expect(generateFullArchive(supabase as any, 'company-1', {
      scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
    })).rejects.toThrow('SIE_READ_LEASE_EXPIRED')
    expect(generateTrialBalance).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenLastCalledWith('finish_sie_period_read', {
      p_company_id: 'company-1', p_token: 'archive-lease', p_require_valid: false,
    })
  })

  describe('scope: period', () => {
    it('archives the systemdokumentation snapshot of the year as JSON and PDF beside the archive-wide JSON', async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      vi.mocked(generateSystemdokumentation).mockResolvedValueOnce({ period: { id: PERIOD_2024.id, name: 'Räkenskapsår 2024' }, behorigheter: { members: [] } } as never)
      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })
      const zip = await JSZip.loadAsync(buffer)
      const label = `${PERIOD_2024.period_start}_${PERIOD_2024.period_end}`
      expect(zip.file(`revision/systemdokumentation/${label}.json`)).not.toBeNull()
      expect(zip.file(`revision/systemdokumentation/${label}.pdf`)).not.toBeNull()
      expect(generateSystemdokumentation).toHaveBeenCalledWith(supabase, 'company-1', PERIOD_2024.id, expect.any(Object))
      const documentation = JSON.parse(await zip.file('revision/systemdokumentation.json')!.async('text'))
      expect(documentation.fullstandig_dokumentation.arkiverad_kopia).toContain('revision/systemdokumentation/')
    })

    it("builds the balance sheet from the period's trial balance instead of a second one", async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      const rows = [{ account_number: '1930', account_name: 'Bank', account_class: 1 }]
      vi.mocked(generateTrialBalance).mockResolvedValueOnce({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true } as never)
      await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })
      expect(generateTrialBalance).toHaveBeenCalledTimes(1)
      expect(generateTrialBalance).toHaveBeenCalledWith(supabase, 'company-1', PERIOD_2024.id, { closingEntry: 'include' })
      expect(balanceSheetFromTrialBalance).toHaveBeenCalledWith(supabase, 'company-1', PERIOD_2024.id, rows)
    })

    it('marks a systemdokumentation snapshot that could not be generated instead of leaving it missing', async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })
      const zip = await JSZip.loadAsync(buffer)
      const label = `${PERIOD_2024.period_start}_${PERIOD_2024.period_end}`
      expect(zip.file(`revision/systemdokumentation/${label}.json`)).toBeNull()
      expect(await zip.file(`revision/systemdokumentation/${label}.error.txt`)!.async('text')).toContain('hittades inte')
    })

    it('exports supplier settlement rules and their legacy limitation for audit interpretation', async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })
      const zip = await JSZip.loadAsync(buffer)
      const documentation = JSON.parse(await zip.file('revision/systemdokumentation.json')!.async('text'))
      const rules = documentation.leverantorsbetalningar_regler
      expect(rules.bankmatchning).toContain('reglerade skulden i fakturans valuta')
      expect(rules.bankmatchning).toContain('3740')
      expect(rules.andring).toContain('PR #2850')
      expect(rules.andring).toContain('app_releases')
      expect(rules.historik).toContain('ändrar inte äldre betalningsrader')
    })

    it('retains custom-account classification beyond the first chart page in system documentation', async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      const chart = createQueuedMockSupabase()
      const custom = { account_number: '9999', account_name: 'Unused custom account', account_class: 9,
        account_type: 'expense', sru_code: null, description: 'Retained source definition', is_active: true }
      chart.enqueueMany([
        { data: Array.from({ length: 1000 }, (_, index) => ({ account_number: String(1000 + index) })) },
        { data: [custom] },
      ])
      const from = supabase.from.getMockImplementation()!
      supabase.from.mockImplementation((table: string) => table === 'chart_of_accounts' ? chart.supabase.from(table) : from(table))

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })
      const zip = await JSZip.loadAsync(buffer)
      const documentation = JSON.parse(await zip.file('revision/systemdokumentation.json')!.async('text'))
      expect(documentation.kontoplan.accounts).toHaveLength(1001)
      expect(documentation.kontoplan.accounts.at(-1)).toEqual(custom)
      expect(documentation.kontoplan.sie_import_regler).toContain('1000-8999')
      expect(chart.findCalls('chart_of_accounts', 'range')).toEqual([[0, 999], [1000, 1999]])
      expect(chart.findCalls('chart_of_accounts', 'eq')).toEqual([['company_id', 'company-1'], ['company_id', 'company-1']])
      expect(chart.findCall('chart_of_accounts', 'select')?.[0]).toContain('account_class')
      expect(chart.findCall('chart_of_accounts', 'select')?.[0]).toContain('sru_code')
    })

    it('refuses incomplete system documentation when a later chart page cannot be read', async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      const chart = createQueuedMockSupabase()
      chart.enqueueMany([
        { data: Array.from({ length: 1000 }, (_, index) => ({ account_number: String(1000 + index) })) },
        { error: { code: '57014', message: 'statement timeout' } },
      ])
      const from = supabase.from.getMockImplementation()!
      supabase.from.mockImplementation((table: string) => table === 'chart_of_accounts' ? chart.supabase.from(table) : from(table))
      await expect(generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })).rejects.toThrow('statement timeout')
    })

    it('archives the kontoplan with each account’s moms setting and ruta as revision/kontoplan.csv', async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      const chart = createQueuedMockSupabase()
      chart.enqueueMany([{ data: [
        { account_number: '1930', account_name: 'Företagskonto', account_class: 1, account_type: 'asset', sru_code: '7281', description: null, is_active: true, default_vat_rate: null, default_vat_treatment: null, vat_box: null },
        { account_number: '4519', account_name: 'Inköp varor EU', account_class: 4, account_type: 'expense', sru_code: null, description: null, is_active: false, default_vat_rate: 0.25, default_vat_treatment: 'reverse_charge_eu_goods', vat_box: null },
      ] }])
      const from = supabase.from.getMockImplementation()!
      supabase.from.mockImplementation((table: string) => table === 'chart_of_accounts' ? chart.supabase.from(table) : from(table))

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })
      const zip = await JSZip.loadAsync(buffer)
      const csv = await zip.file('revision/kontoplan.csv')!.async('text')
      expect(csv.replace(/^﻿/, '').split('\r\n')).toEqual([
        'Konto;Benämning;Status;Momskod;Standard moms;Momsruta;SRU-kod',
        '1930;Företagskonto;Aktiv;;;;7281',
        '4519;Inköp varor EU;Inaktiv;EU-varor (ruta 35/20);25 %;20;',
        '',
      ])
      // The JSON kontoplan carries the same moms columns, read once.
      const documentation = JSON.parse(await zip.file('revision/systemdokumentation.json')!.async('text'))
      expect(documentation.kontoplan.accounts[1]).toMatchObject({ default_vat_treatment: 'reverse_charge_eu_goods', default_vat_rate: 0.25, vat_box: null })
      expect(chart.findCalls('chart_of_accounts', 'select')).toHaveLength(1)
      expect(chart.findCall('chart_of_accounts', 'select')?.[0]).toContain('default_vat_treatment')
      expect(await zip.file('LÄSMIG.txt')!.async('text')).toContain('kontoplan.csv')
    })

    it('leaves revision/kontoplan.csv out of the archive and of LÄSMIG.txt when it cannot be built, and logs it without the rows', async () => {
      enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }])
      const chart = createQueuedMockSupabase()
      chart.enqueueMany([{ data: [
        { account_number: '4519', account_name: 'Inköp varor EU', account_class: 4, account_type: 'expense', sru_code: null, description: null, is_active: true, default_vat_rate: 0.25, default_vat_treatment: 'reverse_charge_eu_goods', vat_box: null },
      ] }])
      const from = supabase.from.getMockImplementation()!
      supabase.from.mockImplementation((table: string) => table === 'chart_of_accounts' ? chart.supabase.from(table) : from(table))
      vi.mocked(vatRutaContributions).mockImplementationOnce(() => {
        throw new Error('projection failed')
      })
      logRecords.length = 0

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, include_documents: false,
      })
      const zip = await JSZip.loadAsync(buffer)
      expect(zip.file('revision/kontoplan.csv')).toBeNull()
      expect(zip.file('revision/systemdokumentation.json')).not.toBeNull()
      expect(await zip.file('LÄSMIG.txt')!.async('text')).not.toContain('kontoplan.csv')
      const record = logRecords.find((r) => r.level === 'error' && r.msg.includes('kontoplan.csv'))
      expect(record).toMatchObject({ companyId: 'company-1', accountCount: 1 })
      expect(JSON.stringify(record)).not.toContain('Inköp varor EU')
    })

    it('generates a ZIP with expected file structure', async () => {
      enqueueMany([
        { data: COMPANY_ROW }, // company_settings
        { data: PERIOD_2024 }, // fiscal_periods (single)
        { data: [] }, // document_attachments
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period',
        period_id: PERIOD_2024.id,
      })

      const zip = await JSZip.loadAsync(buffer)

      expect(zip.file('bokforing.se')).not.toBeNull()
      expect(zip.file('rapporter/saldobalans.json')).not.toBeNull()
      expect(zip.file('rapporter/resultatrakning.json')).not.toBeNull()
      expect(zip.file('rapporter/balansrakning.json')).not.toBeNull()
      expect(zip.file('rapporter/huvudbok.json')).not.toBeNull()
      expect(zip.file('rapporter/grundbok.json')).not.toBeNull()
      expect(zip.file('rapporter/momsdeklaration.json')).not.toBeNull()
      expect(zip.file('dokument/manifest.json')).not.toBeNull()
      expect(zip.file('revision/behandlingshistorik.json')).not.toBeNull()
      expect(zip.file('revision/systemdokumentation.json')).not.toBeNull()
      const documentation = JSON.parse(await zip.file('revision/systemdokumentation.json')!.async('text'))
      expect(documentation.leverantorsfakturor_avrundning_regler.val).toContain('oavsett företagsinställning')
      expect(documentation.leverantorsfakturor_avrundning_regler.registrering).toContain('3740 utan moms')
      expect(documentation.leverantorsfakturor_avrundning_regler.moms).toContain('inte i beskattningsunderlaget')
      expect(documentation.leverantorsfakturor_avrundning_regler.historik).toContain('app_releases')
      expect(documentation.leverantorsfakturor_avrundning_regler.betalning_kontantmetoden).toContain('mindre än 1 krona')
      expect(documentation.leverantorsfakturor_avrundning_regler.betalning_kontantmetoden).toContain('3740 utan moms')
      // Human-readable layer: CSV twins + the Swedish README.
      expect(zip.file('rapporter/saldobalans.csv')).not.toBeNull()
      expect(zip.file('rapporter/resultatrakning.csv')).not.toBeNull()
      expect(zip.file('rapporter/balansrakning.csv')).not.toBeNull()
      expect(zip.file('rapporter/huvudbok.csv')).not.toBeNull()
      const readme = zip.file('LÄSMIG.txt')
      expect(readme).not.toBeNull()
      const readmeText = await readme!.async('text')
      expect(readmeText).toContain('Test AB')
      expect(readmeText).toContain('Räkenskapsår')
    })

    it('handles missing documents gracefully', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: PERIOD_2024 },
        {
          data: [
            {
              id: 'doc-1',
              file_name: 'receipt.pdf',
              storage_path: 'documents/user-1/receipt.pdf',
              journal_entry_id: 'entry-1',
              journal_entries: {
                voucher_number: 17,
                voucher_series: 'A',
                entry_date: '2024-03-15',
              },
            },
          ],
        },
        { data: [{ id: 'entry-1', fiscal_period_id: PERIOD_2024.id }] },
      ])

      supabase.storage.from = vi.fn().mockReturnValue({
        download: vi.fn().mockResolvedValue({
          data: null,
          error: { message: 'File not found' },
        }),
      })

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period',
        period_id: PERIOD_2024.id,
      })

      const zip = await JSZip.loadAsync(buffer)
      const manifestFile = zip.file('dokument/manifest.json')
      expect(manifestFile).not.toBeNull()

      const manifest = JSON.parse(await manifestFile!.async('text'))
      expect(manifest).toHaveLength(1)
      expect(manifest[0].status).toBe('error')
      expect(manifest[0].error).toBe('File not found')
      expect(manifest[0].fiscal_period_id).toBe(PERIOD_2024.id)
      // New manifest fields populated even on error (path is computed before download)
      expect(manifest[0].voucher_number).toBe('A17')
      expect(manifest[0].entry_date).toBe('2024-03-15')
      expect(manifest[0].zip_path).toBe('dokument/2024/A17_receipt.pdf')
    })

    it('falls back to the company-scoped key when the stored pointer is stale', async () => {
      // A concurrent Phase B backfill re-homed the object mid-run: the
      // legacy pointer 404s but the company-scoped copy exists. The archive
      // must contain the bytes, not a manifest error.
      enqueueMany([
        { data: COMPANY_ROW },
        { data: PERIOD_2024 },
        {
          data: [
            {
              id: 'doc-1',
              file_name: 'receipt.pdf',
              storage_path: 'documents/user-1/receipt.pdf',
              journal_entry_id: 'entry-1',
              journal_entries: {
                voucher_number: 17,
                voucher_series: 'A',
                entry_date: '2024-03-15',
              },
            },
          ],
        },
        { data: [{ id: 'entry-1', fiscal_period_id: PERIOD_2024.id }] },
      ])

      const download = vi.fn(async (path: string) =>
        path === 'documents/company-1/user-1/receipt.pdf'
          ? { data: new Blob(['receipt bytes']), error: null }
          : { data: null, error: { message: 'Object not found' } },
      )
      supabase.storage.from = vi.fn().mockReturnValue({ download })

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period',
        period_id: PERIOD_2024.id,
      })

      const zip = await JSZip.loadAsync(buffer)
      const manifest = JSON.parse(await zip.file('dokument/manifest.json')!.async('text'))
      expect(manifest).toHaveLength(1)
      expect(manifest[0].status).toBe('downloaded')
      expect(zip.file('dokument/2024/A17_receipt.pdf')).not.toBeNull()
      // Stored pointer first, alternate layout second.
      expect(download).toHaveBeenNthCalledWith(1, 'documents/user-1/receipt.pdf')
      expect(download).toHaveBeenNthCalledWith(2, 'documents/company-1/user-1/receipt.pdf')
    })

    it('skips documents when include_documents is false', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: PERIOD_2024 },
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period',
        period_id: PERIOD_2024.id,
        include_documents: false,
      })

      const zip = await JSZip.loadAsync(buffer)

      expect(zip.file('dokument/manifest.json')).toBeNull()
      expect(zip.file('bokforing.se')).not.toBeNull()
      expect(zip.file('revision/behandlingshistorik.json')).not.toBeNull()
    })

    it('stops reading the behandlingshistorik once it passes max_bytes, before holding it whole (crm#1703)', async () => {
      const auditRow = (i: number) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        created_at: `2026-09-27T19:22:19.${String(999999 - i).padStart(6, '0')}+00:00`,
        action: 'INSERT',
        new_state: { note: 'x'.repeat(200) },
      })
      const page = (from: number) => Array.from({ length: 500 }, (_, i) => auditRow(from + i))
      mockGetAuditLog
        .mockResolvedValueOnce({ data: page(0) as never, count: 0 })
        .mockResolvedValueOnce({ data: page(500) as never, count: 0 })
      enqueueMany([
        { data: COMPANY_ROW },
        { data: PERIOD_2024 },
      ])

      // One page is about 150 KB of JSON: the second passes 200 KB.
      await expect(
        generateFullArchive(supabase as any, 'company-1', {
          scope: 'period',
          period_id: PERIOD_2024.id,
          include_documents: false,
          max_bytes: 200 * 1024,
        }),
      ).rejects.toBeInstanceOf(ArchiveTooLargeError)
      expect(mockGetAuditLog).toHaveBeenCalledTimes(2)
    })

    it('stops collecting the ZIP once it passes max_bytes', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: PERIOD_2024 },
      ])

      await expect(
        generateFullArchive(supabase as any, 'company-1', {
          scope: 'period',
          period_id: PERIOD_2024.id,
          include_documents: false,
          max_bytes: 1,
        }),
      ).rejects.toBeInstanceOf(ArchiveTooLargeError)
    })

    it('throws when fiscal period not found', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: null },
      ])

      await expect(
        generateFullArchive(supabase as any, 'company-1', {
          scope: 'period',
          period_id: 'nonexistent',
        })
      ).rejects.toThrow('Fiscal period not found')
    })

    it('filters audit trail by period dates', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: PERIOD_2024 },
        { data: [] },
      ])

      await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period',
        period_id: PERIOD_2024.id,
      })

      expect(mockGetAuditLog).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        expect.objectContaining({
          from_date: PERIOD_2024.period_start,
          to_date: `${PERIOD_2024.period_end}T23:59:59.999Z`,
        })
      )
    })

    it("includes audit rows for the period's entries booked outside the window", async () => {
      // Bokslut reality: the FY2024 year-end entry is committed in March 2025,
      // so its audit rows fall outside the period's date window. The year's
      // archive must still carry them (BFNAR 2013:2 kap 8).
      const inWindow: AuditLogEntry = {
        id: 'audit-1',
        user_id: 'user-1',
        company_id: 'company-1',
        action: 'INSERT',
        table_name: 'journal_entries',
        record_id: 'e-1',
        actor_id: 'user-1',
        actor_type: null,
        actor_label: null,
        old_state: null,
        new_state: null,
        description: 'Created journal_entries record',
        created_at: '2024-06-01T10:00:00Z',
      }
      const outOfWindowCommit: AuditLogEntry = {
        ...inWindow,
        id: 'audit-2',
        action: 'COMMIT',
        description: 'Committed journal entry A55',
        created_at: '2025-03-15T09:00:00Z',
      }
      // A line's audit row from before audit_booked_lines (20261211055512)
      // can carry company_id NULL.
      const lineRow: AuditLogEntry = {
        ...inWindow,
        id: 'audit-3',
        company_id: null,
        table_name: 'journal_entry_lines',
        record_id: 'l-1',
        created_at: '2025-03-15T09:00:01Z',
      }

      mockGetAuditLog.mockResolvedValue({ data: [inWindow], count: 1 })

      enqueueMany([
        { data: COMPANY_ROW }, // company_settings
        { data: PERIOD_2024 }, // fiscal_periods
        { data: [] }, // document_attachments
        { data: [{ id: 'e-1' }] }, // journal_entries ids for the period
        { data: [{ id: 'l-1' }] }, // journal_entry_lines ids
        // audit_log by record id: returns the in-window row again (dedupe)
        // plus the two out-of-window rows
        { data: [inWindow, outOfWindowCommit, lineRow] },
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period',
        period_id: PERIOD_2024.id,
      })

      const zip = await JSZip.loadAsync(buffer)
      const history = JSON.parse(
        await zip.file('revision/behandlingshistorik.json')!.async('text')
      ) as Array<{ id: string }>

      // The same bytes JSON.stringify wrote when the history was one string.
      expect(await zip.file('revision/behandlingshistorik.json')!.async('text')).toBe(
        JSON.stringify([lineRow, outOfWindowCommit, inWindow], null, 2)
      )
      // Deduped: audit-1 appears once despite arriving via both fetches.
      expect(history).toHaveLength(3)
      const ids = history.map((h) => h.id)
      expect(ids).toContain('audit-2')
      expect(ids).toContain('audit-3')
      // Newest first, matching getAuditLog's output order.
      expect(ids[0]).toBe('audit-3')
      expect(ids[2]).toBe('audit-1')
    })

    // gnubok_audit_package opens with reports:read, a default scope, and the
    // log holds what every row about pay held before and after a change.
    it('tells an API key without payroll:read that pay was changed, and not what it was', async () => {
      const logged = (id: string, table_name: string, held: Partial<AuditLogEntry>): AuditLogEntry => ({
        id, table_name, user_id: 'user-1', company_id: 'company-1', action: 'UPDATE', record_id: `of-${id}`, actor_id: 'user-1',
        actor_type: 'user', actor_label: 'Ekonomi', old_state: null, new_state: null, description: null, created_at: `2024-06-0${id}T10:00:00Z`, ...held,
      })
      const pay = [
        logged('3', 'employees', { old_state: { first_name: 'Anna', monthly_salary: 41250 }, new_state: { first_name: 'Anna', monthly_salary: 43900 }, description: 'Annas lön ändrad' }),
        // Retyped since: what it held is still somebody's pay.
        logged('2', 'agreements', { old_state: { kind: 'employment', title: 'Avtal Anna' }, new_state: { kind: 'other', title: 'Avtal Anna' } }),
      ]
      const other = logged('1', 'suppliers', { old_state: { bankgiro: '1' }, new_state: { bankgiro: '2' }, description: 'Nytt bankgiro' })

      const logFor = async (key_scopes: string[] | undefined, logRows = [...pay, other], max_bytes?: number) => {
        mockGetAuditLog.mockResolvedValue({ data: logRows, count: logRows.length })
        const on_pay_withheld = vi.fn()
        enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }, { data: [] }, { data: [] }])
        const zip = await JSZip.loadAsync(
          await generateFullArchive(supabase as any, 'company-1', { scope: 'period', period_id: PERIOD_2024.id, key_scopes, on_pay_withheld, max_bytes }),
        )
        const rows = JSON.parse(await zip.file('revision/behandlingshistorik.json')!.async('text')) as AuditLogEntry[]
        return { rows, told: on_pay_withheld.mock.calls.length > 0 }
      }

      // A person in the app brings no key.
      expect(await logFor(undefined)).toEqual({ rows: [...pay, other], told: false })
      expect(await logFor(['reports:read', 'payroll:read'])).toEqual({ rows: [...pay, other], told: false })
      const cut = { old_state: null, new_state: null, description: PAY_CHANGE_WITHHELD }
      expect(await logFor(['reports:read', 'payroll:write'])).toEqual({
        rows: [{ ...pay[0], ...cut, changed_fields: ['monthly_salary'] }, { ...pay[1], ...cut, changed_fields: ['kind'] }, other],
        told: true,
      })

      // What was read out of a document can be a payslip's.
      const read = logged('1', 'document_attachments', { action: 'INSERT', new_state: { file_name: 'skan.pdf', extracted_data: { total: 43900 } } })
      expect(await logFor(['reports:read'], [read])).toEqual({ rows: [{ ...read, new_state: { file_name: 'skan.pdf', extracted_data: READING_WITHHELD }, changed_fields: ['extracted_data', 'file_name'] }], told: true })
      expect(await logFor(['reports:read', 'documents:read'], [read])).toEqual({ rows: [read], told: false })

      // The cap counts the log as it is written: what is left out takes no room.
      const long = [{ ...pay[0], old_state: { note: 'x'.repeat(500_000) } }]
      expect((await logFor(['reports:read'], long, 100_000)).told).toBe(true)
      await expect(logFor(undefined, long, 100_000)).rejects.toBeInstanceOf(ArchiveTooLargeError)
    })
  })

  // #142: the archive used to be built whole in memory, which is why the
  // routes capped it at 80 MB. Streamed, it holds a handful of underlag.
  describe('streamFullArchive', () => {
    const DOC_COUNT = 20

    function enqueueDocuments() {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: PERIOD_2024 },
        {
          data: Array.from({ length: DOC_COUNT }, (_, i) => ({
            id: `doc-${i}`,
            file_name: `kvitto-${i}.pdf`,
            storage_path: `documents/company-1/user-1/doc-${i}.pdf`,
            journal_entry_id: 'entry-1',
            journal_entries: { voucher_number: i + 1, voucher_series: 'A', entry_date: '2024-03-15' },
          })),
        },
        { data: [{ id: 'entry-1', fiscal_period_id: PERIOD_2024.id }] },
      ])
    }

    it('writes the first bytes before reading any underlag, then reads them a few at a time after the ledger lease', async () => {
      enqueueDocuments()
      let started = 0
      let inFlight = 0
      let maxInFlight = 0
      let readInsideLease = false
      supabase.storage.from = vi.fn().mockReturnValue({
        download: vi.fn(async (path: string) => {
          started++
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (!supabase.rpc.mock.calls.some(([name]) => name === 'finish_sie_period_read')) readInsideLease = true
          await new Promise((r) => setTimeout(r, 1))
          inFlight--
          return { data: new Blob([path]), error: null }
        }),
      })

      const zip = streamFullArchive(supabase as any, 'company-1', { scope: 'period', period_id: PERIOD_2024.id })
      const first = await zip.next()
      expect(first.done).toBe(false)
      expect(started).toBe(0)

      const chunks: Uint8Array[] = [first.value as Uint8Array]
      let sawPartialRead = false
      for await (const chunk of zip) {
        chunks.push(chunk)
        if (started > 0 && started < DOC_COUNT) sawPartialRead = true
      }

      expect(sawPartialRead).toBe(true)
      expect(readInsideLease).toBe(false)
      expect(maxInFlight).toBeLessThanOrEqual(7)
      const archive = await JSZip.loadAsync(Buffer.concat(chunks))
      expect(await archive.file('dokument/2024/A20_kvitto-19.pdf')!.async('text')).toBe('documents/company-1/user-1/doc-19.pdf')
      const manifest = JSON.parse(await archive.file('dokument/manifest.json')!.async('text'))
      expect(manifest.map((m: { document_id: string }) => m.document_id)).toEqual(
        Array.from({ length: DOC_COUNT }, (_, i) => `doc-${i}`),
      )
      expect(manifest.every((m: { status: string }) => m.status === 'downloaded')).toBe(true)
    })

    it('records a failed read in the manifest, in document order, and leaves the file out', async () => {
      enqueueDocuments()
      supabase.storage.from = vi.fn().mockReturnValue({
        download: vi.fn(async (path: string) => path === 'documents/company-1/user-1/doc-3.pdf'
          ? { data: null, error: { message: 'Object not found' } }
          : { data: new Blob([path]), error: null }),
      })

      const archive = await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id,
      }))

      const manifest = JSON.parse(await archive.file('dokument/manifest.json')!.async('text'))
      expect(manifest).toHaveLength(DOC_COUNT)
      expect(manifest[3]).toMatchObject({ document_id: 'doc-3', status: 'error', error: 'Object not found' })
      expect(manifest[4]).toMatchObject({ document_id: 'doc-4', status: 'downloaded' })
      expect(archive.file('dokument/2024/A4_kvitto-3.pdf')).toBeNull()
      expect(archive.file('dokument/2024/A5_kvitto-4.pdf')).not.toBeNull()
    })

    // The caller that keeps the archive (the cloud backup) makes it again.
    describe('on_outage', () => {
      const onOutage = vi.fn()
      const archiveOf = async () => JSZip.loadAsync(await collectBytes(streamFullArchive(supabase as any, 'company-1', {
        scope: 'period', period_id: PERIOD_2024.id, on_outage: onOutage,
      })))
      const statusesOf = async (archive: JSZip) =>
        JSON.parse(await archive.file('dokument/manifest.json')!.async('text')).map((m: { status: string }) => m.status)

      it.each([
        ['storage had no room for the call', { name: 'StorageApiError', message: 'Too many connections issued to the database', status: 400, statusCode: '429' }],
        ['a gateway timed out in front of storage', { name: 'StorageApiError', message: '<none>', status: 504 }],
        ['nothing answered', { name: 'StorageUnknownError', message: 'fetch failed' }],
      ])('is called when a file is left out because %s', async (_what, error) => {
        enqueueDocuments()
        supabase.storage.from = vi.fn().mockReturnValue({
          download: vi.fn(async (path: string) => path.endsWith('/doc-3.pdf')
            ? { data: null, error }
            : { data: new Blob([path]), error: null }),
        })

        const statuses = await statusesOf(await archiveOf())

        expect(statuses[3]).toBe('error')
        expect(statuses.filter((s: string) => s === 'downloaded')).toHaveLength(DOC_COUNT - 1)
        expect(onOutage).toHaveBeenCalledTimes(1)
      })

      it('is called when only the second key a file is looked for under met it', async () => {
        enqueueMany([
          { data: COMPANY_ROW },
          { data: PERIOD_2024 },
          { data: [{ id: 'doc-1', file_name: 'kvitto.pdf', storage_path: 'documents/user-1/kvitto.pdf', journal_entry_id: 'entry-1', journal_entries: null }] },
          { data: [{ id: 'entry-1', fiscal_period_id: PERIOD_2024.id }] },
        ])
        supabase.storage.from = vi.fn().mockReturnValue({
          download: vi.fn(async (path: string) => path === 'documents/user-1/kvitto.pdf'
            ? { data: null, error: { name: 'StorageApiError', message: 'Object not found', status: 400, statusCode: '404' } }
            : { data: null, error: { name: 'StorageApiError', message: 'Bad Gateway', status: 502 } }),
        })

        expect(await statusesOf(await archiveOf())).toEqual(['error'])
        expect(onOutage).toHaveBeenCalledTimes(1)
      })

      it('is called when a file stops half way', async () => {
        enqueueDocuments()
        supabase.storage.from = vi.fn().mockReturnValue({
          download: vi.fn(async (path: string) => ({
            data: path.endsWith('/doc-3.pdf')
              ? { arrayBuffer: () => Promise.reject(new TypeError('terminated')) }
              : new Blob([path]),
            error: null,
          })),
        })

        expect((await statusesOf(await archiveOf()))[3]).toBe('error')
        expect(onOutage).toHaveBeenCalledTimes(1)
      })

      it('is not called for a file that is gone', async () => {
        enqueueDocuments()
        supabase.storage.from = vi.fn().mockReturnValue({
          download: vi.fn(async (path: string) => path.endsWith('/doc-3.pdf')
            ? { data: null, error: { name: 'StorageApiError', message: 'Object not found', status: 400, statusCode: '404' } }
            : { data: new Blob([path]), error: null }),
        })

        expect((await statusesOf(await archiveOf()))[3]).toBe('error')
        expect(onOutage).not.toHaveBeenCalled()
      })

      it.each([
        ['no answer', { message: 'TypeError: fetch failed', code: '' }, 1],
        ['a refusal', { message: 'permission denied', code: '42501' }, 0],
      ])('the list of the files got %s: the archive is made, and on_outage called only for an outage', async (_what, error, calls) => {
        enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }, { data: null, error }])

        const archive = await archiveOf()

        expect(await statusesOf(archive)).toEqual([])
        expect(archive.file('bokforing.se')).not.toBeNull()
        expect(onOutage).toHaveBeenCalledTimes(calls)
      })

      it('is called when the reconciliation attachments could not be listed', async () => {
        enqueueDocuments()
        supabase.storage.from = vi.fn().mockReturnValue({ download: vi.fn(async (path: string) => ({ data: new Blob([path]), error: null })) })
        vi.mocked(listAttachmentRowsInRange).mockRejectedValueOnce(
          new Error('Kunde inte hämta underlag', { cause: dbError({ message: 'TypeError: fetch failed', code: '' }, null) }),
        )

        await archiveOf()

        expect(onOutage).toHaveBeenCalledTimes(1)
      })

      // Their .error.txt, or no file at all, was kept for good in a finished year.
      describe.each([
        ['momsdeklarationen', () => vi.mocked(calculateVatDeclaration)],
        ['bokslutsbilagorna', () => vi.mocked(generateBokslutsbilagor)],
        ['systemdokumentationen', () => vi.mocked(generateSystemdokumentation)],
      ])('%s could not be made', (_report, generator) => {
        it.each([
          ['no answer', { message: 'TypeError: fetch failed', code: '' }, 1],
          ['a refusal', { message: 'permission denied', code: '42501' }, 0],
        ])('for %s: the archive is made, and on_outage called only for an outage', async (_what, error, calls) => {
          enqueueMany([{ data: COMPANY_ROW }, { data: PERIOD_2024 }, { data: [] }])
          // As the reports throw it: their own words, the driver's error behind them.
          generator().mockRejectedValueOnce(new Error('read failed', { cause: dbError(error, null) }))

          const archive = await archiveOf()

          expect(archive.file('bokforing.se')).not.toBeNull()
          expect(onOutage).toHaveBeenCalledTimes(calls)
        })
      })
    })
  })

  describe('scope: all', () => {
    it('keeps current retained vouchers and their linked PDF without depending on an original import file', async () => {
      const entry={id:'retained-entry',voucher_number:17,voucher_series:'A',status:'posted',description:'Retained voucher'}
      vi.mocked(generateSIEExport).mockResolvedValueOnce('#FLAGGA 0\n#VER A 17 20240601 "Retained voucher"\n{\n#TRANS 1930 {} 100\n#TRANS 2091 {} -100\n}')
      vi.mocked(generateJournalRegister).mockResolvedValueOnce({entries:[entry],total_entries:1,total_debit:100,total_credit:100,
        period:{start:'2024-01-01',end:'2024-12-31'}} as any)
      enqueueMany([
        {data:COMPANY_ROW},{data:[PERIOD_2024]},
        {data:[{id:'retained-doc',file_name:'retained.pdf',storage_path:'documents/company-1/user-1/retained.pdf',journal_entry_id:entry.id,
          journal_entries:{voucher_number:17,voucher_series:'A',entry_date:'2024-06-01'}}]},
        {data:[{id:entry.id,fiscal_period_id:PERIOD_2024.id}]},
        {data:[]}, // no original SIE source file
      ])
      const zip=await JSZip.loadAsync(await generateFullArchive(supabase as any,'company-1',{scope:'all'}))
      expect(await zip.file('sie/2024-01-01_2024-12-31.se')!.async('text')).toContain('#VER A 17')
      const register=JSON.parse(await zip.file('rapporter/2024-01-01_2024-12-31/grundbok.json')!.async('text'))
      expect(register.entries).toContainEqual(entry)
      expect(zip.file('dokument/2024/A17_retained.pdf')).not.toBeNull()
      const documents=JSON.parse(await zip.file('dokument/manifest.json')!.async('text'))
      expect(documents[0]).toMatchObject({journal_entry_id:entry.id,status:'downloaded'})
    })
    it('generates per-period SIE files and report subfolders', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2023, PERIOD_2024] }, // fiscal_periods (list for fetchAllPeriods)
        { data: [] }, // document_attachments
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })

      const zip = await JSZip.loadAsync(buffer)

      expect(zip.file('sie/2023-01-01_2023-12-31.se')).not.toBeNull()
      expect(zip.file('sie/2024-01-01_2024-12-31.se')).not.toBeNull()
      expect(zip.file('rapporter/2023-01-01_2023-12-31/saldobalans.json')).not.toBeNull()
      expect(zip.file('rapporter/2024-01-01_2024-12-31/saldobalans.json')).not.toBeNull()
      expect(zip.file('rapporter/2024-01-01_2024-12-31/saldobalans.csv')).not.toBeNull()
      expect(zip.file('rapporter/2024-01-01_2024-12-31/huvudbok.csv')).not.toBeNull()
      expect(zip.file('revision/behandlingshistorik.json')).not.toBeNull()
      expect(zip.file('revision/systemdokumentation.json')).not.toBeNull()
      const readmeText = await zip.file('LÄSMIG.txt')!.async('text')
      expect(readmeText).toContain('Hela bokföringen')
      // No root bokforing.se in all-mode
      expect(zip.file('bokforing.se')).toBeNull()
    })

    it('walks the audit trail by keyset: each page starts after the last row of the one before', async () => {
      const auditRow = (i: number) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        created_at: `2026-09-27T19:22:19.${String(999999 - i).padStart(6, '0')}+00:00`,
        action: 'INSERT',
      })
      const firstPage = Array.from({ length: 500 }, (_, i) => auditRow(i))
      mockGetAuditLog
        .mockResolvedValueOnce({ data: firstPage as never, count: 0 })
        .mockResolvedValueOnce({ data: [auditRow(500)] as never, count: 0 })
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        { data: [] },
      ])

      await generateFullArchive(supabase as any, 'company-1', { scope: 'all' })

      expect(mockGetAuditLog).toHaveBeenCalledTimes(2)
      const [first, second] = mockGetAuditLog.mock.calls.map((call) => call[2])
      expect(first).not.toHaveProperty('after')
      expect(second).toMatchObject({
        pageSize: 500,
        includeCount: false,
        after: { created_at: firstPage[499].created_at, id: firstPage[499].id },
      })
      // No page numbers: an OFFSET re-reads every earlier row on each page.
      expect(second).not.toHaveProperty('page')
    })

    it('does not filter audit trail by date in all-mode', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        { data: [] },
      ])

      await generateFullArchive(supabase as any, 'company-1', { scope: 'all' })

      const call = mockGetAuditLog.mock.calls[0]
      expect(call[2]).not.toHaveProperty('from_date')
      expect(call[2]).not.toHaveProperty('to_date')
    })

    it('tags each document with its fiscal_period_id across periods', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2023, PERIOD_2024] },
        {
          data: [
            {
              id: 'doc-2023',
              file_name: 'r23.pdf',
              storage_path: 'documents/company-1/user-1/r23.pdf',
              journal_entry_id: 'e-2023',
              journal_entries: { voucher_number: 7, voucher_series: 'A', entry_date: '2023-06-01' },
            },
            {
              id: 'doc-2024',
              file_name: 'r24.pdf',
              storage_path: 'documents/company-1/user-1/r24.pdf',
              journal_entry_id: 'e-2024',
              journal_entries: { voucher_number: 12, voucher_series: 'B', entry_date: '2024-08-20' },
            },
          ],
        },
        {
          data: [
            { id: 'e-2023', fiscal_period_id: PERIOD_2023.id },
            { id: 'e-2024', fiscal_period_id: PERIOD_2024.id },
          ],
        },
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })

      const zip = await JSZip.loadAsync(buffer)
      const manifestFile = zip.file('dokument/manifest.json')
      expect(manifestFile).not.toBeNull()

      const manifest = JSON.parse(await manifestFile!.async('text'))
      expect(manifest).toHaveLength(2)
      const byId = Object.fromEntries(
        (
          manifest as Array<{
            document_id: string
            fiscal_period_id: string | null
            voucher_number: string | null
            zip_path: string | null
          }>
        ).map((m) => [m.document_id, m])
      )
      expect(byId['doc-2023'].fiscal_period_id).toBe(PERIOD_2023.id)
      expect(byId['doc-2024'].fiscal_period_id).toBe(PERIOD_2024.id)
      expect(byId['doc-2023'].voucher_number).toBe('A7')
      expect(byId['doc-2024'].voucher_number).toBe('B12')
      expect(byId['doc-2023'].zip_path).toBe('dokument/2023/A7_r23.pdf')
      expect(byId['doc-2024'].zip_path).toBe('dokument/2024/B12_r24.pdf')

      // Files actually written under the new path
      expect(zip.file('dokument/2023/A7_r23.pdf')).not.toBeNull()
      expect(zip.file('dokument/2024/B12_r24.pdf')).not.toBeNull()
    })

    it('routes draft entries and orphans to dokument/_okopplade and disambiguates collisions', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        {
          data: [
            // True orphan: uploaded but never linked to any entry. Backups
            // must still carry it (inbox items are räkenskapsinformation).
            {
              id: 'doc-orphan',
              file_name: 'inbox.pdf',
              storage_path: 'documents/company-1/user-1/inbox.pdf',
              journal_entry_id: null,
              journal_entries: null,
            },
            // Draft entry: journal_entry_id present but voucher_number is null
            {
              id: 'doc-draft',
              file_name: 'invoice.pdf',
              storage_path: 'documents/company-1/user-1/invoice.pdf',
              journal_entry_id: 'e-draft',
              journal_entries: { voucher_number: null, voucher_series: 'A', entry_date: null },
            },
            // Two posted docs that collide on the same voucher+filename
            {
              id: 'doc-collide-1234abcd-ee',
              file_name: 'kvitto.pdf',
              storage_path: 'documents/company-1/user-1/kvitto-1.pdf',
              journal_entry_id: 'e-posted',
              journal_entries: { voucher_number: 5, voucher_series: 'A', entry_date: '2024-05-01' },
            },
            {
              id: 'doc-collide-5678efgh-ff',
              file_name: 'kvitto.pdf',
              storage_path: 'documents/company-1/user-1/kvitto-2.pdf',
              journal_entry_id: 'e-posted',
              journal_entries: { voucher_number: 5, voucher_series: 'A', entry_date: '2024-05-01' },
            },
          ],
        },
        // entryIdToPeriodId map: draft and posted both resolve to PERIOD_2024
        {
          data: [
            { id: 'e-draft', fiscal_period_id: PERIOD_2024.id },
            { id: 'e-posted', fiscal_period_id: PERIOD_2024.id },
          ],
        },
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })

      const zip = await JSZip.loadAsync(buffer)
      const manifest = JSON.parse(await zip.file('dokument/manifest.json')!.async('text')) as Array<{
        document_id: string
        voucher_number: string | null
        zip_path: string | null
      }>
      const byId = Object.fromEntries(manifest.map((m) => [m.document_id, m]))

      // Unlinked orphan -> _okopplade, included in the backup
      expect(byId['doc-orphan'].voucher_number).toBeNull()
      expect(byId['doc-orphan'].zip_path).toBe('dokument/_okopplade/inbox.pdf')

      // Draft -> _okopplade, no voucher prefix
      expect(byId['doc-draft'].voucher_number).toBeNull()
      expect(byId['doc-draft'].zip_path).toBe('dokument/_okopplade/invoice.pdf')

      // First posted doc gets the canonical path
      expect(byId['doc-collide-1234abcd-ee'].zip_path).toBe('dokument/2024/A5_kvitto.pdf')
      // Second posted doc gets the id-suffix disambiguation before the extension
      expect(byId['doc-collide-5678efgh-ff'].zip_path).toBe(
        'dokument/2024/A5_kvitto_doc-coll.pdf'
      )

      // All files exist in the ZIP
      expect(zip.file('dokument/_okopplade/inbox.pdf')).not.toBeNull()
      expect(zip.file('dokument/_okopplade/invoice.pdf')).not.toBeNull()
      expect(zip.file('dokument/2024/A5_kvitto.pdf')).not.toBeNull()
      expect(zip.file('dokument/2024/A5_kvitto_doc-coll.pdf')).not.toBeNull()
    })

    // A photo mailed as kvitto.pdf lay in the ZIP as kvitto.pdf, and the PDF
    // reader it opened in called it damaged.
    it('names each file in the ZIP after the type it is stored as, and keeps every one of them', async () => {
      const posted = { journal_entry_id: 'e-posted', journal_entries: { voucher_number: 5, voucher_series: 'A', entry_date: '2024-05-01' } }
      const document = (id: string, file_name: string, mime_type: string | null) => ({
        id, file_name, mime_type, storage_path: `documents/company-1/user-1/${id}`, ...posted,
      })
      const longName = `${'kvitto-'.repeat(20)}.pdf`
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        {
          data: [
            document('11111111-photo', 'kvitto.pdf', 'image/jpeg'),
            // Named as the photo above now is, in another case: one file on a
            // disk that does not tell the two apart.
            document('22222222-photo', 'Kvitto.JPG', 'image/jpeg'),
            document('33333333-photo', 'kvitto.png', 'image/jpeg'),
            document('44444444-pdf', 'kvitto.pdf', 'application/pdf'),
            document('55555555-pdf', '../../faktura', 'application/pdf'),
            document('66666666-long', longName, 'application/pdf'),
            document('77777777-zip', 'avtal.docx', 'application/zip'),
            document('88888888-none', 'underlag.bin', null),
          ],
        },
        { data: [{ id: 'e-posted', fiscal_period_id: PERIOD_2024.id }] },
      ])
      supabase.storage.from = vi.fn().mockReturnValue({ download: vi.fn(async (path: string) => ({ data: new Blob([path]), error: null })) })

      const zip = await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', { scope: 'all' }))
      const manifest = JSON.parse(await zip.file('dokument/manifest.json')!.async('text')) as Array<{ document_id: string; file_name: string; storage_path: string; zip_path: string }>

      expect(manifest.map((m) => [m.file_name, m.zip_path])).toEqual([
        ['kvitto.pdf', 'dokument/2024/A5_kvitto.jpg'],
        ['Kvitto.JPG', 'dokument/2024/A5_Kvitto_22222222.JPG'],
        ['kvitto.png', 'dokument/2024/A5_kvitto_33333333.jpg'],
        ['kvitto.pdf', 'dokument/2024/A5_kvitto.pdf'],
        ['../../faktura', 'dokument/2024/A5_.._.._faktura.pdf'],
        [longName, `dokument/2024/A5_${longName.slice(0, 120)}.pdf`],
        ['avtal.docx', 'dokument/2024/A5_avtal.docx'],
        ['underlag.bin', 'dokument/2024/A5_underlag.bin'],
      ])
      // The list of files names what is in the archive: each path holds that document.
      for (const entry of manifest) expect(await zip.file(entry.zip_path)!.async('text')).toBe(entry.storage_path)
      expect(new Set(manifest.map((m) => m.zip_path.toLowerCase())).size).toBe(manifest.length)
    })

    it('keeps a hostile name inside its folder, and a file whose path another file already has', async () => {
      const orphan = (id: string, file_name: string, mime_type: string | null) => ({
        id, file_name, mime_type, storage_path: `documents/company-1/user-1/${id}`, journal_entry_id: null, journal_entries: null,
      })
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        {
          data: [
            orphan('aaaaaaaa-1', '..', null),
            orphan('bbbbbbbb-1', '..', 'image/jpeg'),
            orphan('cccccccc-1', '..\\..\\kvitto.pdf', 'image/jpeg'),
            orphan('dddddddd-1', 'kvitto.jpg', 'image/jpeg'),
            orphan('eeeeeeee-1', 'kvitto_ffffffff.jpg', 'image/jpeg'),
            orphan('ffffffff-1', 'kvitto.pdf', 'image/jpeg'),
            // Every name its id gives is taken by files that came before it.
            orphan('gggggggg-0', 'lunch.jpg', 'image/jpeg'),
            orphan('gggggggg-1', 'lunch_hhhhhhhh.jpg', 'image/jpeg'),
            orphan('gggggggg-2', 'lunch_hhhhhhhh-1.jpg', 'image/jpeg'),
            orphan('hhhhhhhh-1', 'lunch.jpg', 'image/jpeg'),
          ],
        },
        { data: [{ id: 'e-posted', fiscal_period_id: PERIOD_2024.id }] },
      ])
      supabase.storage.from = vi.fn().mockReturnValue({ download: vi.fn(async (path: string) => ({ data: new Blob([path]), error: null })) })

      const zip = await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', { scope: 'all' }))
      const manifest = JSON.parse(await zip.file('dokument/manifest.json')!.async('text')) as Array<{ storage_path: string; zip_path: string }>

      expect(manifest.map((m) => m.zip_path)).toEqual([
        'dokument/_okopplade/aaaaaaaa-1',
        'dokument/_okopplade/bbbbbbbb-1.jpg',
        'dokument/_okopplade/.._.._kvitto.jpg',
        'dokument/_okopplade/kvitto.jpg',
        'dokument/_okopplade/kvitto_ffffffff.jpg',
        'dokument/_okopplade/kvitto_ffffffff-1.jpg',
        'dokument/_okopplade/lunch.jpg',
        'dokument/_okopplade/lunch_hhhhhhhh.jpg',
        'dokument/_okopplade/lunch_hhhhhhhh-1.jpg',
        'dokument/_okopplade/lunch_hhhhhhhh-1_2.jpg',
      ])
      for (const entry of manifest) expect(await zip.file(entry.zip_path)!.async('text')).toBe(entry.storage_path)
    })

    it('names the reconciliation underlag the same way, and keeps two that become the same', async () => {
      const attachment = (id: string, file_name: string, mime_type: string) => ({
        id, account_key: 'manual:2350', through_date: '2024-12-31', file_name, mime_type, size_bytes: 4, note: null, sha256: 'ab',
        storage_bucket: 'documents', storage_path: `documents/company-1/reconciliation/manual_2350/2024-12-31/${id}`,
        uploaded_by: 'user-1', uploaded_at: '2025-01-10T08:00:00Z', removed_at: null, removed_by: null, removed_reason: null,
      })
      enqueueMany([{ data: COMPANY_ROW }, { data: [PERIOD_2024] }, { data: [] }])
      vi.mocked(listAttachmentRowsInRange).mockResolvedValueOnce([
        attachment('11111111-a', 'kontoutdrag.pdf', 'image/jpeg'),
        attachment('22222222-b', 'Kontoutdrag.JPG', 'image/jpeg'),
        attachment('33333333-c', 'kontoutdrag.pdf', 'application/pdf'),
        // A row written past the upload route, which takes the slashes out.
        attachment('44444444-d', '../../../saldo.pdf', 'application/pdf'),
      ] as any)
      supabase.storage.from = vi.fn().mockReturnValue({ download: vi.fn(async (path: string) => ({ data: new Blob([path]), error: null })) })

      const zip = await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', { scope: 'all' }))
      const manifest = JSON.parse(await zip.file('bilagor/manifest.json')!.async('text')) as Array<{ file_name: string; storage_path: string; zip_path: string }>

      expect(manifest.map((m) => [m.file_name, m.zip_path.replace(/^bilagor\/[^/]+\/manual_2350\//, '')])).toEqual([
        ['kontoutdrag.pdf', '2024-12-31_kontoutdrag.jpg'],
        ['Kontoutdrag.JPG', '2024-12-31_Kontoutdrag_22222222.JPG'],
        ['kontoutdrag.pdf', '2024-12-31_kontoutdrag.pdf'],
        ['../../../saldo.pdf', '2024-12-31_.._.._.._saldo.pdf'],
      ])
      for (const entry of manifest) expect(await zip.file(entry.zip_path)!.async('text')).toBe(entry.storage_path)
    })

    it('keeps an archived company readable even before its first fiscal period', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [] },
      ])

      const zip=await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', { scope: 'all' }))
      expect(zip.file('revision/behandlingshistorik.json')).not.toBeNull()
      expect(zip.file('dokument/manifest.json')).not.toBeNull()
    })

    it.each([
      ['legacy', 'other-company/import-2.se'],
      ['legacy', 'legacy-user/import-2.se'],
      ['legacy', 'other-user/import-1.se'],
      ['provided_text', 'other-company/sie-jobs/' + 'a'.repeat(64) + '.se'],
      ['provided_text', 'company-1/../other-company/import-2.se'],
      ['provided_text', 'company-1/%2e%2e/other-company/import-2.se'],
      ['original_bytes', 'other-company/sie-originals/' + 'a'.repeat(64) + '.se'],
    ])('refuses a caller-selected %s source path before a privileged download: %s', async (format, path) => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        { data: [] },
        { data: [{
          id: 'import-1', user_id: 'legacy-user', filename: 'original.se', file_hash: 'a'.repeat(64),
          file_storage_path: path, status: 'failed', fiscal_period_id: PERIOD_2024.id,
          manifest: { originalSource: { format, path, sha256: 'a'.repeat(64) } },
        }] },
        { data: [] },
        ...buildMasterDataQueue({}),
      ])

      const zip = await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', { scope: 'all' }))
      expect(supabase.storage.from).not.toHaveBeenCalled()
      expect(zip.file('sie/original/import-1_original.se')).toBeNull()
      const manifest = JSON.parse(await zip.file('sie/original/manifest.json')!.async('text'))
      expect(manifest).toEqual([expect.objectContaining({ import_id: 'import-1', status: 'missing' })])
    })

    it.each(['legacy', 'legacy_user', 'original_bytes', 'provided_text'])('includes imported SIE sources and master data (%s)', async (sourceFormat) => {
      const durable = sourceFormat === 'original_bytes'
      const rawHash = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'
      const importRow = {
        id: 'import-1',
        user_id: 'legacy-user',
        filename: 'original.se',
        file_hash: sourceFormat === 'provided_text' ? rawHash : 'abc123',
        file_storage_path: sourceFormat === 'provided_text' ? `company-1/sie-jobs/${rawHash}.se` :
          sourceFormat === 'legacy_user' ? 'legacy-user/import-1.se' : 'company-1/import-1.se',
        ...(durable ? {manifest:{originalSource:{format:'original_bytes',path:`company-1/sie-originals/${rawHash}.se`,sha256:rawHash}}} : {}),
        ...(sourceFormat === 'provided_text' ? {manifest:{originalSource:{format:'provided_text'}}} : {}),
        org_number: '5560000000',
        company_name: 'Test AB',
        sie_type: 4,
        fiscal_year_start: '2024-01-01',
        fiscal_year_end: '2024-12-31',
        accounts_count: 42,
        transactions_count: 120,
        status: 'completed',
        fiscal_period_id: PERIOD_2024.id,
        imported_at: '2024-11-01T10:00:00Z',
        created_at: '2024-11-01T09:55:00Z',
      }

      // Master-data dump runs sequentially over MASTER_DATA_DUMP_TABLES.
      // Direct tables issue one query; via-tables issue a parent-id query and,
      // when parents exist, one chunked child query.
      const masterDataQueue = buildMasterDataQueue({
        direct: {
          customers: [{ id: 'cust-1', name: 'Acme AB' }],
          historical_receivable_references: [{
            id: 'historical-1', company_id: 'company-1', invoice_number: 'H-100',
            customer_name: 'Historic customer AB', payment_journal_entry_id: 'payment-1', decision: 'approved',
          }],
          company_settings: [COMPANY_ROW],
        },
        via: {
          invoice_items: {
            parents: [{ id: 'inv-1', currency: 'SEK', exchange_rate: null }],
            children: [{ id: 'item-1', invoice_id: 'inv-1', description: 'Konsulttid' }],
          },
        },
      })

      enqueueMany([
        { data: COMPANY_ROW }, // fetchCompany
        { data: [PERIOD_2024] }, // fetchAllPeriods
        { data: [] }, // document_attachments
        { data: [importRow] }, // sie_imports
        { data: [{ source_account: '9999', target_account: '1510' }] }, // sie_account_mappings
        ...masterDataQueue,
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })
      const zip = await JSZip.loadAsync(buffer)

      const originalFile = zip.file('sie/original/import-1_original.se')
      expect(originalFile).not.toBeNull()

      const manifestFile = zip.file('sie/original/manifest.json')
      expect(manifestFile).not.toBeNull()
      const manifest = JSON.parse(await manifestFile!.async('text'))
      expect(manifest[0].import_id).toBe('import-1')
      expect(manifest[0].status).toBe('downloaded')
      expect(manifest[0].storage_path).toBe(durable ? `company-1/sie-originals/${rawHash}.se` : importRow.file_storage_path)
      expect(manifest[0].sha256_hash).toBe(durable ? rawHash : importRow.file_hash)

      const imports = JSON.parse(await zip.file('sie/imports.json')!.async('text'))
      expect(imports[0].filename).toBe('original.se')
      expect(zip.file('sie/account_mappings.json')).not.toBeNull()
      // Paged on a unique order, so no page boundary repeats or skips a
      // mapping past the first 1000 (the #58 class, #96).
      expect(findCalls('sie_account_mappings', 'order')).toEqual([
        ['source_account', { ascending: true }],
        ['id', { ascending: true }],
      ])

      // Every table in the dump contract gets a file, even when empty.
      for (const t of MASTER_DATA_DUMP_TABLES) {
        expect(zip.file(`data/${t.file}`), `data/${t.file}`).not.toBeNull()
      }

      const customers = JSON.parse(await zip.file('data/customers.json')!.async('text'))
      expect(customers).toEqual([{ id: 'cust-1', name: 'Acme AB' }])

      const historical = JSON.parse(await zip.file('data/historical_receivable_references.json')!.async('text'))
      expect(historical).toEqual([{
        id: 'historical-1', company_id: 'company-1', invoice_number: 'H-100',
        customer_name: 'Historic customer AB', payment_journal_entry_id: 'payment-1', decision: 'approved',
      }])

      // Child table fetched via parent ids (invoice_items has no company_id).
      // A SEK company's rows are unchanged apart from the appended unit.
      const items = JSON.parse(await zip.file('data/invoice_items.json')!.async('text'))
      expect(items).toEqual([
        {
          id: 'item-1',
          invoice_id: 'inv-1',
          description: 'Konsulttid',
          invoice_currency: 'SEK',
          invoice_exchange_rate: null,
        },
      ])
      expect(supabase.rpc).toHaveBeenCalledWith(
        'export_invoice_delivery_evidence',
        { p_company_id: 'company-1' },
      )
    })

    it('makes a foreign-currency invoice line readable without joining the parent', async () => {
      // A revisor opening data/invoice_items.json must be able to tell that
      // line_total 1000 is EUR, not SEK. The row's own `unit` column says
      // "st" (the quantity unit), so nothing in the file used to state the
      // money unit: it was only recoverable by joining data/invoices.json.
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        { data: [] }, // document_attachments
        { data: [] }, // sie_imports
        { data: [] }, // sie_account_mappings
        ...buildMasterDataQueue({
          via: {
            invoice_items: {
              parents: [
                { id: 'inv-eur', currency: 'EUR', exchange_rate: 11.23 },
                { id: 'inv-sek', currency: 'SEK', exchange_rate: null },
              ],
              children: [
                {
                  id: 'item-eur',
                  invoice_id: 'inv-eur',
                  description: 'Konsulttid',
                  quantity: 10,
                  unit: 'st',
                  unit_price: 100,
                  line_total: 1000,
                  vat_amount: 250,
                },
                {
                  id: 'item-sek',
                  invoice_id: 'inv-sek',
                  description: 'Support',
                  line_total: 500,
                  vat_amount: 125,
                },
              ],
            },
          },
        }),
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })
      const zip = await JSZip.loadAsync(buffer)
      const items = JSON.parse(
        await zip.file('data/invoice_items.json')!.async('text')
      ) as Array<Record<string, unknown>>

      const byId = Object.fromEntries(items.map((i) => [i.id as string, i]))
      expect(byId['item-eur'].invoice_currency).toBe('EUR')
      expect(byId['item-eur'].invoice_exchange_rate).toBe(11.23)
      // The SEK line says SEK explicitly rather than leaving it implied.
      expect(byId['item-sek'].invoice_currency).toBe('SEK')
      expect(byId['item-sek'].invoice_exchange_rate).toBeNull()

      // Every money-bearing row states its unit: no row is ambiguous.
      for (const item of items) {
        expect(item, `row ${item.id} has no unit`).toHaveProperty('invoice_currency')
        expect(item.invoice_currency).not.toBeNull()
      }

      // Additive: the row keeps every column it shipped with before, and the
      // unit is appended rather than replacing anything.
      expect(byId['item-eur']).toMatchObject({
        id: 'item-eur',
        invoice_id: 'inv-eur',
        description: 'Konsulttid',
        quantity: 10,
        unit: 'st',
        unit_price: 100,
        line_total: 1000,
        vat_amount: 250,
      })
    })

    it('carries the unit on supplier invoice lines and receipt lines too', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        { data: [] }, // document_attachments
        { data: [] }, // sie_imports
        { data: [] }, // sie_account_mappings
        ...buildMasterDataQueue({
          via: {
            supplier_invoice_items: {
              parents: [{ id: 'sinv-1', currency: 'USD', exchange_rate: 9.87 }],
              children: [
                { id: 'sitem-1', supplier_invoice_id: 'sinv-1', line_total: 200 },
              ],
            },
            // receipts has no exchange_rate column: currency alone.
            receipt_line_items: {
              parents: [{ id: 'rec-1', currency: 'NOK' }],
              children: [{ id: 'rline-1', receipt_id: 'rec-1', line_total: 49 }],
            },
          },
        }),
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })
      const zip = await JSZip.loadAsync(buffer)

      const supplierItems = JSON.parse(
        await zip.file('data/supplier_invoice_items.json')!.async('text')
      )
      expect(supplierItems[0].supplier_invoice_currency).toBe('USD')
      expect(supplierItems[0].supplier_invoice_exchange_rate).toBe(9.87)

      const receiptLines = JSON.parse(
        await zip.file('data/receipt_line_items.json')!.async('text')
      )
      expect(receiptLines[0].receipt_currency).toBe('NOK')
      expect(receiptLines[0]).not.toHaveProperty('receipt_exchange_rate')
    })

    it('does not invent a unit for rot/rut payout items (parent has no currency)', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        { data: [] }, // document_attachments
        { data: [] }, // sie_imports
        { data: [] }, // sie_account_mappings
        ...buildMasterDataQueue({
          via: {
            rot_rut_payout_request_items: {
              parents: [{ id: 'req-1' }],
              children: [
                { id: 'ritem-1', request_id: 'req-1', requested_amount: 5000 },
              ],
            },
          },
        }),
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })
      const zip = await JSZip.loadAsync(buffer)
      const rows = JSON.parse(
        await zip.file('data/rot_rut_payout_request_items.json')!.async('text')
      )

      // HUS-avdrag is SEK by statute and the parent carries no currency
      // column, so there is nothing to copy: the row stays as the DB has it.
      expect(rows).toEqual([
        { id: 'ritem-1', request_id: 'req-1', requested_amount: 5000 },
      ])
    })

    // The archive is what a company leaving Accounted keeps as its BFL
    // 7-year record. A representation answer given in chat is documented in
    // full only in invoice_inbox_items.channel_context: the verifikat line
    // caps at 220 chars and drops whole names ("… och N till"), while
    // Skatteverket wants every deltagare. So the answers must be exported.
    it('exports the chat answers behind a verifikat, in full', async () => {
      const participants = Array.from({ length: 10 }, (_, i) => ({
        name: `Deltagare Efternamnsson ${i + 1}`,
        company: 'Företagsnamnet Aktiebolag',
      }))
      const inboxRow = {
        id: 'inbox-1',
        created_at: '2024-06-01T10:00:00Z',
        source: 'whatsapp',
        status: 'confirmed',
        document_id: 'doc-1',
        matched_transaction_id: 'tx-1',
        created_journal_entry_id: 'je-1',
        created_supplier_invoice_id: null,
        channel_context: {
          channel: 'whatsapp',
          representation: {
            participants,
            purpose: 'avtalsförhandling',
            event_date: '2024-06-01',
            raw_answer: 'tio personer, avtalsförhandling',
            answered_at: '2024-06-01T18:00:00Z',
          },
        },
      }

      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        { data: [] }, // document_attachments
        { data: [] }, // sie_imports
        { data: [] }, // sie_account_mappings
        ...buildMasterDataQueue({ direct: { invoice_inbox_items: [inboxRow] } }),
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
      })
      const zip = await JSZip.loadAsync(buffer)
      const rows = JSON.parse(
        await zip.file('data/invoice_inbox_items.json')!.async('text')
      ) as Array<Record<string, any>>

      // Every deltagare survives, not the three that fit on the verifikat line.
      expect(rows[0].channel_context.representation.participants).toHaveLength(10)
      expect(rows[0].channel_context.representation.raw_answer).toBe(
        'tio personer, avtalsförhandling'
      )
      // Tied to what was booked from it, so a revisor can find the verifikat.
      expect(rows[0].created_journal_entry_id).toBe('je-1')

      // A projection, not the whole row: inbox workflow state (email bodies,
      // OCR output, error messages) stays out of the archive.
      const select = findCall('invoice_inbox_items', 'select')?.[0] as string
      expect(select).toContain('channel_context')
      expect(select).toContain('created_journal_entry_id')
      expect(select).not.toContain('email_body_text')
      expect(select).not.toContain('extracted_data')
      expect(select).not.toBe('*')
    })

    it('skips raw SIE blobs when include_documents is false but keeps metadata', async () => {
      enqueueMany([
        { data: COMPANY_ROW },
        { data: [PERIOD_2024] },
        {
          data: [
            {
              id: 'import-1',
              filename: 'x.se',
              file_hash: 'h',
              file_storage_path: 'company-1/import-1.se',
              status: 'completed',
              imported_at: '2024-11-01T10:00:00Z',
              created_at: '2024-11-01T09:55:00Z',
            },
          ],
        }, // sie_imports
        { data: [] }, // sie_account_mappings
      ])

      const buffer = await generateFullArchive(supabase as any, 'company-1', {
        scope: 'all',
        include_documents: false,
      })
      const zip = await JSZip.loadAsync(buffer)

      expect(zip.file('sie/imports.json')).not.toBeNull()
      expect(zip.file('sie/account_mappings.json')).not.toBeNull()
      expect(zip.file('sie/original/import-1_x.se')).toBeNull()
      expect(zip.file('sie/original/manifest.json')).toBeNull()
      expect(zip.file('data/customers.json')).not.toBeNull()
    })
  })
})

describe('streamBaseDataArchive', () => {
  let supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']
  let enqueueMany: ReturnType<typeof createQueuedMockSupabase>['enqueueMany']

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAuditLog.mockResolvedValue({ data: [], count: 0 })
    const mock = createQueuedMockSupabase()
    supabase = mock.supabase
    installArchiveReadLease(supabase)
    enqueueMany = mock.enqueueMany
  })

  it('bundles unlinked documents, master data, SIE sources and the audit trail', async () => {
    const masterDataQueue = buildMasterDataQueue({
      direct: { customers: [{ id: 'cust-1', name: 'Acme AB' }] },
    })

    enqueueMany([
      { data: COMPANY_ROW }, // fetchCompany
      { data: [PERIOD_2024] }, // fetchAllPeriods
      {
        data: [
          // Orphan: goes into Grunddata.
          {
            id: 'doc-orphan',
            file_name: 'inbox.pdf',
            storage_path: 'documents/company-1/user-1/inbox.pdf',
            journal_entry_id: null,
            journal_entries: null,
          },
          // Linked to a posted entry: belongs to the period archive, not here.
          {
            id: 'doc-linked',
            file_name: 'kvitto.pdf',
            storage_path: 'documents/company-1/user-1/kvitto.pdf',
            journal_entry_id: 'e-1',
            journal_entries: { voucher_number: 5, voucher_series: 'A', entry_date: '2024-05-01' },
          },
        ],
      }, // document_attachments
      { data: [{ id: 'e-1', fiscal_period_id: PERIOD_2024.id }] }, // entry->period map
      { data: [] }, // sie_imports
      { data: [] }, // sie_account_mappings
      ...masterDataQueue,
    ])

    // Two rows in one page: the history is written a row at a time.
    const history = [
      { id: 'audit-2', action: 'UPDATE', old_state: { name: 'Acme' }, new_state: { name: 'Acme € Ny' }, created_at: '2024-06-02T10:00:00Z' },
      { id: 'audit-1', action: 'INSERT', old_state: null, new_state: { name: 'Acme' }, created_at: '2024-06-01T10:00:00Z' },
    ] as unknown as AuditLogEntry[]
    mockGetAuditLog.mockResolvedValueOnce({ data: history, count: 0 })

    const buffer = await collectBytes(streamBaseDataArchive(supabase as any, 'company-1'))
    const zip = await JSZip.loadAsync(buffer)

    // The same bytes JSON.stringify wrote when the history was one string.
    expect(await zip.file('revision/behandlingshistorik.json')!.async('text')).toBe(
      JSON.stringify(history, null, 2)
    )

    const manifest = JSON.parse(await zip.file('dokument/manifest.json')!.async('text'))
    expect(manifest).toHaveLength(1)
    expect(manifest[0].document_id).toBe('doc-orphan')
    expect(zip.file('dokument/_okopplade/inbox.pdf')).not.toBeNull()

    expect(zip.file('data/customers.json')).not.toBeNull()
    expect(zip.file('sie/imports.json')).not.toBeNull()
    expect(zip.file('revision/behandlingshistorik.json')).not.toBeNull()
    expect(zip.file('revision/systemdokumentation.json')).not.toBeNull()

    const readme = await zip.file('LÄSMIG.txt')!.async('text')
    expect(readme).toContain('Grunddata')
    // Period-scoped content stays out of Grunddata.
    expect(zip.file('bokforing.se')).toBeNull()
    expect(zip.file('rapporter/saldobalans.json')).toBeNull()
  })

  it.each([
    ['storage is away', { name: 'StorageApiError', message: 'Service Unavailable', status: 503 }, 1],
    ['the file is gone', { name: 'StorageApiError', message: 'Object not found', status: 400, statusCode: '404' }, 0],
  ])('leaves out an imported SIE file when %s, and tells an outage from a lost file', async (_what, error, calls) => {
    enqueueMany([
      { data: COMPANY_ROW },
      { data: [PERIOD_2024] },
      { data: [] }, // document_attachments
      { data: [{ id: 'import-1', user_id: 'user-1', filename: 'original.se', file_hash: 'abc123', file_storage_path: 'company-1/import-1.se' }] },
      { data: [] }, // sie_account_mappings
      ...buildMasterDataQueue({}),
    ])
    supabase.storage.from = vi.fn().mockReturnValue({ download: vi.fn().mockResolvedValue({ data: null, error }) })
    const onOutage = vi.fn()

    const zip = await JSZip.loadAsync(await collectBytes(streamBaseDataArchive(supabase as any, 'company-1', { on_outage: onOutage })))

    const manifest = JSON.parse(await zip.file('sie/original/manifest.json')!.async('text'))
    expect(manifest).toEqual([expect.objectContaining({ import_id: 'import-1', status: 'missing' })])
    expect(onOutage).toHaveBeenCalledTimes(calls)
  })

  it.each([
    ['no answer', { message: 'TypeError: fetch failed', code: '' }, 1],
    ['a refusal', { message: 'permission denied', code: '42501' }, 0],
  ])('notes a register that got %s in its file, and calls on_outage only for an outage', async (_what, error, calls) => {
    const registers = buildMasterDataQueue({}) as { data: unknown; error?: unknown }[]
    registers[MASTER_DATA_DUMP_TABLES.findIndex((table) => table.name === 'customers')] = { data: null, error }
    enqueueMany([{ data: COMPANY_ROW }, { data: [PERIOD_2024] }, { data: [] }, { data: [] }, { data: [] }, ...registers])
    const onOutage = vi.fn()

    const zip = await JSZip.loadAsync(await collectBytes(streamBaseDataArchive(supabase as any, 'company-1', { on_outage: onOutage })))

    expect(JSON.parse(await zip.file('data/customers.json')!.async('text'))).toEqual({ error: error.message, rows: [] })
    expect(onOutage).toHaveBeenCalledTimes(calls)
  })
})

describe('estimateArchiveSize', () => {
  let supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']
  let enqueueMany: ReturnType<typeof createQueuedMockSupabase>['enqueueMany']

  beforeEach(() => {
    vi.clearAllMocks()
    const mock = createQueuedMockSupabase()
    supabase = mock.supabase
    enqueueMany = mock.enqueueMany
  })

  it('sums document file_size_bytes in all-mode plus overhead', async () => {
    enqueueMany([
      {
        data: [
          { file_size_bytes: 1_000_000, journal_entry_id: 'e1' },
          { file_size_bytes: 2_500_000, journal_entry_id: 'e2' },
        ],
        count: 2,
      },
    ])

    const result = await estimateArchiveSize(supabase as any, 'company-1', 'all')

    expect(result.document_bytes).toBe(3_500_000)
    expect(result.document_count).toBe(2)
    // overhead is +8 MB
    expect(result.total_bytes).toBe(3_500_000 + 8 * 1024 * 1024)
  })

  it('returns overhead only when no documents in scope', async () => {
    enqueueMany([
      { data: [], count: 0 }, // journal_entries for periodEntryIds
      { data: [], count: 0 }, // document_attachments
    ])

    const result = await estimateArchiveSize(supabase as any, 'company-1', 'period', 'p-1')

    expect(result.document_bytes).toBe(0)
    expect(result.document_count).toBe(0)
    expect(result.total_bytes).toBe(8 * 1024 * 1024)
  })

  it('paginates the all-mode document read past the page cap', async () => {
    const firstPage = Array.from({ length: 1000 }, () => ({ file_size_bytes: 1_000 }))
    enqueueMany([
      { data: firstPage }, // full first page forces a second fetch
      { data: [{ file_size_bytes: 1_000 }] },
    ])

    const result = await estimateArchiveSize(supabase as any, 'company-1', 'all')

    expect(result.document_count).toBe(1001)
    expect(result.document_bytes).toBe(1_001_000)
  })

  it('chunks the period-mode entry-id filter and sums across chunks', async () => {
    // 250 posted entries -> three IN() chunks of max 100 ids. An unchunked
    // implementation consumes a single document response and undercounts.
    const entryIds = Array.from({ length: 250 }, (_, i) => ({ id: `e${i}` }))
    enqueueMany([
      { data: entryIds }, // journal_entries for periodEntryIds
      { data: [{ file_size_bytes: 100 }] }, // chunk 1
      { data: [{ file_size_bytes: 200 }] }, // chunk 2
      { data: [{ file_size_bytes: 300 }] }, // chunk 3
    ])

    const result = await estimateArchiveSize(supabase as any, 'company-1', 'period', 'p-1')

    expect(result.document_count).toBe(3)
    expect(result.document_bytes).toBe(600)
  })
})

// fetchAllRows reads the pages of a long read side by side from the third
// on. The paged mock answers each read with the range set on its query when
// it is sent, as PostgREST does, so a query shared between the pages is
// answered with the last page's range for all of them.
describe('a year past two pages of posted entries', () => {
  const ENTRIES = manyRows(2_500, (i) => ({
    id: `entry-${String(i).padStart(5, '0')}`,
    fiscal_period_id: PERIOD_2024.id,
  }))
  // On the third page of the year's entries, ordered by id.
  const LATE_ENTRY = ENTRIES[2_100]
  const LATE_DOCUMENT = {
    id: 'doc-late',
    file_name: 'kvitto.pdf',
    storage_path: 'documents/company-1/user-1/kvitto.pdf',
    journal_entry_id: LATE_ENTRY.id,
    journal_entries: { voucher_number: 2_101, voucher_series: 'A', entry_date: '2024-11-29' },
  }

  function archiveSupabase() {
    const { supabase } = createPagedMockSupabase({
      company_settings: [COMPANY_ROW],
      fiscal_periods: [PERIOD_2024],
      journal_entries: ENTRIES,
      document_attachments: [LATE_DOCUMENT],
    })
    installArchiveReadLease(supabase)
    return Object.assign(supabase, {
      storage: {
        from: vi.fn().mockReturnValue({
          download: vi.fn(async (path: string) => ({ data: new Blob([path]), error: null })),
        }),
      },
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAuditLog.mockResolvedValue({ data: [], count: 0 })
  })

  it('keeps a document on such an entry in the year archive', async () => {
    const supabase = archiveSupabase()

    const zip = await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', {
      scope: 'period', period_id: PERIOD_2024.id,
    }))

    const manifest = JSON.parse(await zip.file('dokument/manifest.json')!.async('text'))
    expect(manifest.map((m: { document_id: string }) => m.document_id)).toEqual(['doc-late'])
    expect(await zip.file('dokument/2024/A2101_kvitto.pdf')!.async('text')).toBe(LATE_DOCUMENT.storage_path)
  })

  it('names the year of a document on such an entry in the full archive', async () => {
    const supabase = archiveSupabase()

    const zip = await JSZip.loadAsync(await generateFullArchive(supabase as any, 'company-1', { scope: 'all' }))

    const manifest = JSON.parse(await zip.file('dokument/manifest.json')!.async('text'))
    expect(manifest).toHaveLength(1)
    expect(manifest[0]).toMatchObject({ document_id: 'doc-late', fiscal_period_id: PERIOD_2024.id })
  })
})
