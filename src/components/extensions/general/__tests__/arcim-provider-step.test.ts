import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

import { FileOnlyStep, ProviderStep, offeredProviders, replacedCopyUnderlagOffer } from '../ArcimMigrationWorkspace'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

type ConnectionStatus = NonNullable<ComponentProps<typeof ProviderStep>['connectionStatus']>

const FORTNOX_CONSENT = {
  id: 'consent-1',
  provider: 'fortnox' as const,
  status: 1,
  createdAt: '2026-10-01T09:00:00Z',
}

const COMPLETED_IMPORT = {
  id: 'import-1',
  filename: 'migration-sie-2025.se',
  status: 'completed',
  accounts_count: 120,
  transactions_count: 340,
  company_name: null,
  fiscal_year_start: '2025-01-01',
  fiscal_year_end: '2025-12-31',
  imported_at: '2026-10-09T10:00:00Z',
  created_at: '2026-10-09T10:00:00Z',
}

const BOKIO_CONSENT = {
  id: 'consent-2',
  provider: 'bokio' as const,
  status: 1,
  createdAt: '2026-10-01T09:00:00Z',
}

/** Visma still delivers the ledger only as an uploaded SIE file (Bokio exports it over the API). */
const VISMA_CONSENT = { ...BOKIO_CONSENT, id: 'consent-4', provider: 'visma' as const }

function status(imported: boolean, consents: ConnectionStatus['consents'] = [FORTNOX_CONSENT]): ConnectionStatus {
  return {
    consents,
    sieImports: imported ? [COMPLETED_IMPORT] : [],
    hasCompletedSieImport: imported,
    latestCompletedSieImport: imported ? COMPLETED_IMPORT : null,
    unfinishedConnect: null,
    entityCounts: { customers: 0, suppliers: 0, invoices: 0 },
  }
}

function render(connectionStatus: ConnectionStatus | null, locale: 'sv' | 'en' = 'sv'): string {
  const step = createElement(ProviderStep, {
    onSelect: () => {},
    onResync: () => {},
    onFetchDocuments: () => {},
    onDisconnect: () => {},
    connectionStatus,
    isLoadingStatus: false,
  })
  return renderToString(
    createElement(
      IntlProvider,
      { locale, messages: locale === 'en' ? en : sv, timeZone: 'Europe/Stockholm' },
      step,
    ),
  )
}

const fetchDocuments = sv.extensions.ext_arcim_documents_fetch_action
const connectAnother = 'Anslut ytterligare system'

// The line said that all 50 were on their verifikat; 46 were on their invoice only.
describe('ProviderStep, a finished run whose invoice copies are on no verifikat', () => {
  const run = {
    provider: 'visma', startedAt: '2026-10-22T08:53:31Z', updatedAt: '2026-10-22T09:20:11Z',
    complete: true, total: 50, scanned: 50, linked: 50, skipped: 0, unmatched: 0, failed: 0, locked: 0,
    lockedPeriods: [], unmatchedSamples: [], unreachableSources: [], nextCursor: null, stalled: false,
  }
  const page = (invoiceOnly: number, locale?: 'en') =>
    render({ ...status(true, [{ ...FORTNOX_CONSENT, provider: 'visma' }]), latestDocumentImport: { ...run, invoiceOnly } }, locale)
      .replace(/<!-- -->/g, '')

  it('counts only those on a verifikat, and says where the others are', () => {
    expect(page(46)).toContain('4 av 50 finns på verifikaten.')
    expect(page(46)).toMatch(/Kundfakturorna från [^<]*Visma[^<]* som PDF: 46 bara på fakturan\./)
    expect(page(46, 'en')).toMatch(/The customer invoices from [^<]*Visma[^<]* as PDF: 46 on the invoice only\./)
  })

  it('says nothing of invoices when every copy is on its verifikat', () => {
    expect(page(0)).toContain('50 av 50 finns på verifikaten.')
    expect(page(0)).not.toContain('bara på fakturan')
  })
})

describe('ProviderStep, a company without a completed ledger import (crm#1118)', () => {
  it('offers to continue the import, not to sync again', () => {
    const html = render(status(false))
    expect(html).toContain(sv.extensions.ext_arcim_continue_import)
    expect(html).not.toContain(sv.extensions.ext_arcim_resync)
    // The provider list points at the same button.
    expect(html).toContain(`Använd ”${sv.extensions.ext_arcim_continue_import}” ovan`)
  })

  it('is headed as the move to finish, not as connecting another system', () => {
    const html = render(status(false))
    expect(html).toContain(sv.extensions.ext_arcim_continue_import_heading)
    expect(html).not.toContain(connectAnother)
  })

  // Underlag link to imported verifikat by voucher number, so the import
  // cannot run yet; a hidden button left a customer looking for it, so the
  // row shows it disabled and says what comes first.
  it('shows Hämta underlag disabled and says the bookkeeping comes first', () => {
    const html = render(status(false))
    expect(html).toContain(fetchDocuments)
    const fetchButton = html.slice(html.lastIndexOf('<button', html.indexOf(fetchDocuments)), html.indexOf(fetchDocuments))
    // The attribute, not the disabled: utility classes every Button carries.
    expect(fetchButton).toMatch(/\sdisabled=""/)
    expect(fetchButton).not.toContain('bg-primary')
    expect(html).toContain(sv.extensions.ext_arcim_documents_fetch_after_ledger)
    expect(html).not.toContain(sv.extensions.ext_arcim_documents_fetch_after_sie)
  })

  it('tells a Visma connection the bookkeeping comes as a SIE file first', () => {
    const html = render(status(false, [VISMA_CONSENT]))
    const fetchButton = html.slice(html.lastIndexOf('<button', html.indexOf(fetchDocuments)), html.indexOf(fetchDocuments))
    expect(fetchButton).toMatch(/\sdisabled=""/)
    expect(html).toContain(sv.extensions.ext_arcim_documents_fetch_after_sie)
    expect(html).not.toContain(sv.extensions.ext_arcim_documents_fetch_after_ledger)
  })

  it('keeps Fortsätt importen as the row\'s first action', () => {
    const html = render(status(false))
    expect(html.indexOf(sv.extensions.ext_arcim_continue_import)).toBeLessThan(html.indexOf(fetchDocuments))
  })

  it('says nothing about the bookkeeping coming first once it is imported', () => {
    expect(render(status(true))).not.toContain(sv.extensions.ext_arcim_documents_fetch_after_ledger)
  })

  it('says the same in English', () => {
    const html = render(status(false), 'en')
    expect(html).toContain(en.extensions.ext_arcim_documents_fetch_action)
    expect(html).toContain(en.extensions.ext_arcim_documents_fetch_after_ledger)
  })
})

describe('ProviderStep, a status that could not be read', () => {
  // The page keeps no status then (null). It said that Visma and Bokio need a
  // SIE file first, also to a company whose ledger was imported long ago.
  it('asks for no SIE file and closes no provider: the server still refuses one that comes too early', () => {
    const html = render(null)
    expect(html).toContain('Bokio')
    expect(html).not.toContain('SIE krävs först')
    expect(html).not.toContain('Ladda upp SIE-fil')
  })

  it('still asks for it when the company has no imported ledger', () => {
    const html = render(status(false, []))
    expect(html).toContain('SIE krävs först')
    expect(html).toContain('Ladda upp SIE-fil')
  })
})

describe('ProviderStep, a company with an imported ledger', () => {
  it('keeps the re-run, the underlag import and the heading for another system', () => {
    const html = render(status(true))
    expect(html).toContain(sv.extensions.ext_arcim_resync)
    expect(html).toContain(fetchDocuments)
    expect(html).toContain(connectAnother)
    expect(html).not.toContain(sv.extensions.ext_arcim_continue_import)
    expect(html).not.toContain(sv.extensions.ext_arcim_continue_import_heading)
  })

  // Customers re-ran the whole migration to get their files (PH 185, PH 180):
  // the underlag import is the row's first, filled action, the re-run says
  // what it is, and the provider list no longer points at the re-run.
  it('leads with Hämta underlag and names the re-run for what it is', () => {
    const html = render(status(true))
    expect(sv.extensions.ext_arcim_resync).toBe('Kör migreringen igen')
    expect(html.indexOf(fetchDocuments)).toBeLessThan(html.indexOf(sv.extensions.ext_arcim_resync))
    const fetchButton = html.slice(html.lastIndexOf('<button', html.indexOf(fetchDocuments)), html.indexOf(fetchDocuments))
    expect(fetchButton).toContain('bg-primary')
    expect(html).toContain(sv.extensions.ext_arcim_connected_above)
    expect(html).not.toContain(`Använd &quot;${sv.extensions.ext_arcim_resync}&quot; ovan`)
  })
})

describe('ProviderStep, a connection the latest underlag run found refused (B11)', () => {
  const refusedRun = {
    provider: 'fortnox',
    startedAt: '2026-10-22T17:30:00Z',
    updatedAt: '2026-10-22T17:50:20Z',
    complete: false,
    total: 4610,
    scanned: 1200,
    linked: 1190,
    skipped: 5,
    unmatched: 5,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    unreachableSources: [],
    nextCursor: 'file-1200',
    needsReconnect: true,
    stalled: true,
  }

  it('says the run waits for a reconnect and offers it in place of Hämta underlag', () => {
    const html = render({ ...status(true), latestDocumentImport: refusedRun })
    expect(html).toContain('Fortnox behöver kopplas igen')
    expect(html).toContain('Koppla Fortnox igen')
    expect(html).not.toContain(fetchDocuments)
  })

  it('keeps Hämta underlag once a run got through again', () => {
    const html = render({ ...status(true), latestDocumentImport: { ...refusedRun, needsReconnect: false, stalled: false } })
    expect(html).toContain(fetchDocuments)
    expect(html).not.toContain('Koppla Fortnox igen')
  })

  it('leaves another provider row alone', () => {
    const html = render({ ...status(true, [FORTNOX_CONSENT, BOKIO_CONSENT]), latestDocumentImport: refusedRun })
    expect(html).toContain('Koppla Fortnox igen')
    expect(html).toContain(fetchDocuments)
  })
})

describe('ProviderStep, a finished run without the files on the verifikat', () => {
  const finishedRun = {
    provider: 'fortnox',
    startedAt: '2026-11-22T17:30:00Z',
    updatedAt: '2026-11-22T17:50:20Z',
    complete: true,
    total: 12,
    scanned: 12,
    linked: 12,
    skipped: 0,
    unmatched: 0,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    unreachableSources: [
      { source: 'voucher_files' as const, scope: 'connectfile' as const, reason: 'permission' as const, providerMessage: null },
    ],
    nextCursor: null,
    stalled: false,
    voucherFilesNeedReconnect: true as const,
  }
  const missing = sv.extensions.ext_arcim_documents_last_run_voucher_files_reconnect
    .replaceAll('{provider}', 'Fortnox').replaceAll('"', '&quot;')

  it('makes the reconnect the main button and says what is missing and what the button does', () => {
    const html = render({ ...status(true), latestDocumentImport: finishedRun })
    expect(html).toContain('Koppla Fortnox igen</button>')
    expect(html).not.toContain(fetchDocuments)
    expect(html).toContain(missing)
    // Said once: not in the list of what was left out as well.
    expect(html).not.toContain(sv.extensions.ext_arcim_documents_last_run_unreachable_voucher_files)
  })

  it('keeps naming what else was left out', () => {
    const html = render({ ...status(true), latestDocumentImport: { ...finishedRun, unmatched: 3 } })
    expect(html).toContain('Kom inte med: 3 utan matchande verifikat.')
    expect(html).toContain(missing)
  })

  it('keeps Hämta underlag and the plain list where the server cannot ask for the access', () => {
    const { voucherFilesNeedReconnect: _asked, ...run } = finishedRun
    const html = render({ ...status(true), latestDocumentImport: run })
    expect(html).toContain(fetchDocuments)
    expect(html).not.toContain('Koppla Fortnox igen</button>')
    expect(html).toContain(sv.extensions.ext_arcim_documents_last_run_unreachable_voucher_files)
  })

  it('does not offer to remove the key beside the reconnect that needs it', () => {
    const idle = [{ ...FORTNOX_CONSENT, keyUse: 'idle' as const }]
    const html = render({ ...status(true, idle), latestDocumentImport: finishedRun })
    expect(html).not.toContain(sv.extensions.ext_arcim_key_remove)
    expect(html).toContain('Koppla från Fortnox')
    expect(render(status(true, idle))).toContain(sv.extensions.ext_arcim_key_remove)
  })

  it('offers the reconnect, not another fetch, for underlag left on reversed copies too', () => {
    expect(replacedCopyUnderlagOffer({ ...status(true), underlagOnReplacedCopies: 3, latestDocumentImport: finishedRun }, true))
      .toMatchObject({ consentId: 'consent-1', reconnect: true })
  })

  it('says it in English', () => {
    const html = render({ ...status(true), latestDocumentImport: finishedRun }, 'en')
    expect(html).toContain('The documents on the vouchers and supplier invoices are still in Fortnox.')
    expect(html).toContain('Reconnect Fortnox</button>')
  })
})

describe('ProviderStep, a Visma or Bokio connection before the SIE upload', () => {
  it('keeps the re-run, since the ledger has to come in as a SIE file first', () => {
    const html = render(status(false, [VISMA_CONSENT]))
    expect(html).toContain(sv.extensions.ext_arcim_resync)
    expect(html).not.toContain(sv.extensions.ext_arcim_continue_import)
    expect(html).toContain('Ladda upp SIE-fil')
    expect(html).toContain(sv.extensions.ext_arcim_connected_above)
  })

  it('labels each connection by what it can do when Fortnox and Visma sit side by side', () => {
    const html = render(status(false, [FORTNOX_CONSENT, VISMA_CONSENT]))
    expect(html).toContain(sv.extensions.ext_arcim_continue_import)
    expect(html).toContain(sv.extensions.ext_arcim_resync)
  })
})

describe('ProviderStep in English', () => {
  it('names the connection action and points at the row in the same language, imported or not', () => {
    const continuing = render(status(false), 'en')
    expect(continuing).toContain(`Use &quot;${en.extensions.ext_arcim_continue_import}&quot; above`)

    const imported = render(status(true), 'en')
    expect(imported).toContain(en.extensions.ext_arcim_resync)
    expect(imported).toContain(en.extensions.ext_arcim_connected_above)
    expect(imported).not.toContain(sv.extensions.ext_arcim_resync)
  })
})

describe('ProviderStep, the provider cards', () => {
  const ALL = ['fortnox', 'visma', 'bokio', 'bjornlunden', 'briox', 'wint'] as const

  it('shows no WINT card when the server leaves WINT out', () => {
    const html = render({ ...status(true, []), enabledProviders: ['fortnox', 'visma', 'bokio', 'bjornlunden', 'briox'] })
    expect(html).not.toContain('/logos/wint.png')
    expect(html).toContain('/logos/fortnox.svg')
  })

  it('shows the WINT card once the server names it', () => {
    const html = render({ ...status(true, []), enabledProviders: [...ALL] })
    expect(html).toContain('/logos/wint.png')
  })

  it('keeps WINT hidden for a server that does not say which providers it can connect', () => {
    expect(offeredProviders(null).map((p) => p.id)).not.toContain('wint')
    expect(offeredProviders({}).map((p) => p.id)).toEqual(['fortnox', 'visma', 'bokio', 'bjornlunden', 'briox'])
  })
})

describe('ProviderStep, a system that takes no new connections (Björn Lundén)', () => {
  const PROVIDERS = ['fortnox', 'visma', 'bokio', 'bjornlunden', 'briox'] as const
  const fresh = (): ConnectionStatus => ({ ...status(false, []), enabledProviders: [...PROVIDERS] })
  const blConsent = { ...FORTNOX_CONSENT, id: 'consent-3', provider: 'bjornlunden' as const }
  const connectWithKey = 'Anslut med företagsnyckel'

  afterEach(() => vi.unstubAllEnvs())

  it('stays in the list, open to press, as a SIE file instead of a connection', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const html = render(fresh())
    const at = html.lastIndexOf('/logos/bjornlunden.png')
    const row = html.slice(html.lastIndexOf('<button', at), html.indexOf('</button>', at))
    expect(row).toContain(sv.extensions.ext_arcim_file_only)
    expect(row).not.toMatch(/\sdisabled=""/)
    expect(html).not.toContain(connectWithKey)
    expect(render(fresh(), 'en')).toContain(en.extensions.ext_arcim_file_only)
  })

  it('is not named among the systems the bookkeeping is fetched from', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    expect(render(fresh())).toContain('Gäller inte Fortnox, Bokio och Briox, där hämtas')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    expect(render(fresh())).toContain('Gäller inte Fortnox, Bokio, Björn Lundén och Briox, där hämtas')
  })

  it('offers the file, never another try, after a login that did not go through', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const unfinished = (provider: 'bjornlunden' | 'briox') =>
      render({ ...fresh(), unfinishedConnect: { provider, startedAt: '2026-10-01T09:00:00Z' } })
    expect(unfinished('bjornlunden')).toContain(sv.extensions.ext_arcim_unfinished_connect_sie)
    expect(unfinished('bjornlunden')).not.toContain(sv.extensions.ext_arcim_unfinished_connect_retry)
    expect(unfinished('briox')).toContain(sv.extensions.ext_arcim_unfinished_connect_retry)
  })

  it('leaves a connection it already has as it is', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const html = render({ ...status(true, [blConsent]), enabledProviders: [...PROVIDERS] })
    expect(html).toContain(sv.extensions.ext_arcim_resync)
    expect(html).toContain(sv.extensions.ext_arcim_connected_above)
    expect(html).not.toContain(sv.extensions.ext_arcim_file_only)
  })

  it('connects on a self-hosted install', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const html = render(fresh())
    expect(html).toContain(connectWithKey)
    expect(html).not.toContain(sv.extensions.ext_arcim_file_only)
  })

  const fileStep = (locale: string, messages: typeof sv | typeof en, error: string | null) => renderToString(
    createElement(
      IntlProvider,
      { locale, messages, timeZone: 'Europe/Stockholm' },
      createElement(FileOnlyStep, { provider: 'bjornlunden', error, onBack: () => {} }),
    ),
  )

  it.each([['sv', sv], ['en', en]] as const)('says why, where the file is and where to leave it (%s)', (locale, messages) => {
    const html = fileStep(locale, messages, null)
    expect(html).not.toContain('text-destructive')
    expect(html).toContain(messages.import.sie_upload.file_only.replace('{provider}', 'Björn Lundén'))
    expect(html).toContain('BL Administration: Arkiv → Export → SIE (bokföring)')
    expect(html).toContain('Lundify: Inställningar → Export')
    expect(html).toContain('href="/import?mode=sie"')
  })

  it('says so when the server did not answer, and still offers the file', () => {
    const html = fileStep('sv', sv, 'Servern svarade inte.')
    expect(html).toContain('Servern svarade inte.')
    expect(html).toContain('href="/import?mode=sie"')
    const source = readFileSync(resolve(__dirname, '../ArcimMigrationWorkspace.tsx'), 'utf8')
    expect(source).toContain('<FileOnlyStep provider={selectedProvider} error={error} onBack={handleBackToProviders} />')
  })

  // The status holds accepted connections only, and none when it was not read:
  // a login stored before its first import finished is known to /connect alone.
  it('asks the server on every choice, and settles on the file when it refuses', () => {
    const source = readFileSync(resolve(__dirname, '../ArcimMigrationWorkspace.tsx'), 'utf8')
    const choose = source.slice(source.indexOf('const handleSelectProvider ='), source.indexOf('const handleBackToProviders ='))
    const [before, after] = choose.split("fetch('/api/extensions/ext/arcim-migration/connect'")
    expect(before).toContain("setStep(comesAsFile(provider, connectionStatus) ? 'file' : 'connect')")
    expect(before).not.toContain('return')
    expect(after).toMatch(/=== 'BL_CONNECTION_REFUSED'\) \{\s+setStep\('file'\)/)
  })

  it('drops an answer that comes after Tillbaka or another choice', () => {
    const source = readFileSync(resolve(__dirname, '../ArcimMigrationWorkspace.tsx'), 'utf8')
    const choose = source.slice(source.indexOf('const handleSelectProvider ='), source.indexOf('const handleBackToProviders ='))
    const answered = choose.slice(choose.indexOf('await res.json()'))
    // Checked before the first thing the answer changes, and again on a failure.
    expect(answered.indexOf('if (!onScreen()) return')).toBeGreaterThan(-1)
    expect(answered.indexOf('if (!onScreen()) return')).toBeLessThan(answered.indexOf('set'))
    expect(answered).toContain('if (onScreen()) setError(')
    expect(answered).toContain('if (onScreen()) setIsLoading(false)')
    const back = source.slice(source.indexOf('const handleBackToProviders ='), source.indexOf('const handleResync ='))
    expect(back).toContain('connectRequestRef.current = null')
    expect(source.match(/onBack=\{handleBackToProviders\}/g)).toHaveLength(2)
  })
})

// crm#1476 / PH 219: "is the Bokio key still used after the migration, and can
// Accounted change anything in Bokio with it?" The row answers both.
describe('ProviderStep, what the stored key is still for', () => {
  const idle = { ...BOKIO_CONSENT, keyUse: 'idle' as const }
  const idleLine = sv.extensions.ext_arcim_key_idle.replaceAll('{provider}', 'Bokio')
  const removeKey = sv.extensions.ext_arcim_key_remove

  it('says a finished migration no longer uses the key, that Accounted only reads, and offers to remove it', () => {
    const html = render(status(true, [idle]))
    expect(html).toContain(idleLine)
    expect(idleLine).toContain('läser bara')
    expect(html).toContain(removeKey)
    // One way out per row: the named button replaces the bare icon.
    expect(html).not.toContain('aria-label="Koppla från Bokio"')
  })

  it('says the key still fetches missing invoice rows, and keeps only the icon', () => {
    const html = render(status(true, [{ ...BOKIO_CONSENT, keyUse: 'invoice_rows' }]))
    expect(html).toContain(sv.extensions.ext_arcim_key_in_use_rows.replaceAll('{provider}', 'Bokio'))
    expect(html).not.toContain(removeKey)
    expect(html).toContain('aria-label="Koppla från Bokio"')
  })

  it('says nothing about the key while the migration runs or when the server did not tell', () => {
    for (const consent of [{ ...BOKIO_CONSENT, keyUse: 'migration' as const }, BOKIO_CONSENT]) {
      const html = render(status(true, [consent]))
      expect(html).not.toContain(idleLine)
      expect(html).not.toContain(removeKey)
      expect(html).toContain('aria-label="Koppla från Bokio"')
    }
  })

  it('names the key and the button in English', () => {
    const html = render(status(true, [idle]), 'en')
    expect(html).toContain(en.extensions.ext_arcim_key_idle.replaceAll('{provider}', 'Bokio'))
    expect(html).toContain(en.extensions.ext_arcim_key_remove)
  })
})

// #51: an earlier "Hämta underlag" put the files on the first copy of each
// verifikat, and a re-run migration then reversed that copy, so the live
// verifikat lacks them. The page offers the same run again.
describe('ProviderStep, underlag left on reversed copies by a re-run migration (#51)', () => {
  const line = sv.extensions.ext_arcim_documents_on_replaced_copies.replace('{count}', '12')
  const RUN = {
    provider: 'fortnox',
    startedAt: '2026-10-22T17:30:00Z',
    updatedAt: '2026-10-22T17:50:20Z',
    complete: true,
    total: 40,
    scanned: 40,
    linked: 0,
    skipped: 40,
    unmatched: 0,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    unreachableSources: [],
    nextCursor: null,
    stalled: false,
  }
  // The sentence and its action: one attention line (the amber glyph, then
  // the sentence), the action a button in it.
  const attnLine = (html: string) => {
    const start = html.indexOf(line)
    if (start === -1) return null
    const end = html.indexOf('</button>', start)
    return html.slice(html.lastIndexOf('<svg', start), end === -1 ? undefined : end + '</button>'.length)
  }

  it('says how many verifikat lack their underlag and offers Hämta underlag in the same line', () => {
    const html = render({ ...status(true), underlagOnReplacedCopies: 12 })
    const attn = attnLine(html)
    expect(attn).toContain('fill-warning')
    expect(attn).toContain(`>${fetchDocuments}</button>`)
  })

  it('shows nothing when no verifikat is in that state, or for a server that predates the count', () => {
    expect(attnLine(render({ ...status(true), underlagOnReplacedCopies: 0 }))).toBeNull()
    expect(attnLine(render(status(true)))).toBeNull()
  })

  it('shows nothing before a ledger import, or without a connection that serves underlag', () => {
    expect(attnLine(render({ ...status(false), underlagOnReplacedCopies: 12 }))).toBeNull()
    const briox = { ...FORTNOX_CONSENT, id: 'consent-3', provider: 'briox' as const }
    expect(attnLine(render({ ...status(true, [briox]), underlagOnReplacedCopies: 12 }))).toBeNull()
  })

  it('stays quiet while a run is moving on that connection', () => {
    const running = { ...RUN, complete: false, nextCursor: 'file-20', scanned: 20 }
    expect(attnLine(render({ ...status(true), underlagOnReplacedCopies: 12, latestDocumentImport: running }))).toBeNull()
  })

  it('offers the reconnect when the latest run stopped for one', () => {
    const refused = { ...RUN, complete: false, nextCursor: 'file-20', needsReconnect: true, stalled: true }
    const attn = attnLine(render({ ...status(true), underlagOnReplacedCopies: 12, latestDocumentImport: refused }))
    expect(attn).toContain('>Koppla Fortnox igen</button>')
  })

  it('says the same in English', () => {
    const html = render({ ...status(true), underlagOnReplacedCopies: 12 }, 'en')
    expect(html).toContain('12 vouchers lack documents that are still on reversed copies from an earlier import.')
    expect(html).toContain(`>${en.extensions.ext_arcim_documents_fetch_action}</button>`)
  })

  it('runs it on the connection the latest run used: its files are the ones left behind', () => {
    const both = status(true, [FORTNOX_CONSENT, BOKIO_CONSENT])
    expect(replacedCopyUnderlagOffer({ ...both, underlagOnReplacedCopies: 3, latestDocumentImport: { ...RUN, provider: 'bokio' } }, true))
      .toEqual({ consentId: 'consent-2', provider: 'bokio', count: 3, reconnect: false })
    expect(replacedCopyUnderlagOffer({ ...both, underlagOnReplacedCopies: 3 }, true))
      .toEqual({ consentId: 'consent-1', provider: 'fortnox', count: 3, reconnect: false })
  })
})

describe('deep-linked provider preselect (PH 245)', () => {
  // The effect lives in the workspace component, which needs a browser to
  // mount; its rule is pinned on the source, as for the other effects here.
  const source = readFileSync(resolve(__dirname, '../ArcimMigrationWorkspace.tsx'), 'utf8')
  const effect = source.slice(
    source.indexOf('const preselectedRef = useRef(false)'),
    source.indexOf('void handleSelectProvider(provider.id)'),
  )

  it('waits for the connection status before it decides', () => {
    expect(effect).toContain('if (isLoadingStatus) return')
  })

  it('stays on the provider list, where Hämta underlag is, once a migration from that provider ran', () => {
    expect(effect).toMatch(
      /connectionStatus\?\.hasCompletedSieImport &&\s+connectionStatus\.consents\.some\(\(consent\) => consent\.provider === provider\.id\)/,
    )
    const stop = effect.slice(effect.indexOf('connectionStatus.consents.some'))
    expect(stop.indexOf('preselectedRef.current = true\n      return')).toBeGreaterThan(-1)
  })
})

// A migration that brought every verifikat and no underlag (no run ever
// fetched them) read as the bookkeeping not having come over: the connection
// now says how many verifikat wait for their files and the two ways on.
describe('ProviderStep, underlag no run fetched', () => {
  it('names the count, the fetch and the files under the connection', () => {
    const html = render({ ...status(true), underlagNotFetched: { provider: 'fortnox', vouchers: 1240 } })
    expect(html).toContain('Underlag från Fortnox har inte hämtats: de 1')
    expect(html).toContain('240 importerade verifikaten finns i bokföringen men saknar underlag')
    expect(html).toContain(sv.extensions.ext_arcim_documents_not_fetched_files.replace('{provider}', 'Fortnox'))
    expect(html).toContain('href="/import?mode=underlag"')
    expect(html).toContain(fetchDocuments)
  })

  it('says it in English', () => {
    const html = render({ ...status(true), underlagNotFetched: { provider: 'fortnox', vouchers: 1 } }, 'en')
    expect(html).toContain('the imported voucher is in the books but has no document')
  })

  // "Stannade vid 0 av 0" read as nothing to fetch, and gave no reason.
  it('says why a run stopped before it had a file, beside the count and the ways in', () => {
    const stopped = {
      provider: 'fortnox', startedAt: '2026-10-22T08:50:00Z', updatedAt: '2026-10-22T09:20:11Z', complete: false,
      total: 0, scanned: 0, linked: 0, skipped: 0, unmatched: 0, failed: 0, locked: 0, lockedPeriods: [], unmatchedSamples: [],
      unreachableSources: [], nextCursor: null, driver: 'server' as const, serverFailures: 5, stalled: true, continuesOnServer: false,
    }
    const page = (latestDocumentImport: ConnectionStatus['latestDocumentImport'], locale?: 'en') =>
      render({ ...status(true), latestDocumentImport, underlagNotFetched: { provider: 'fortnox', vouchers: 12 } }, locale)

    const early = page(stopped)
    expect(early).toContain('Hämtningen av underlag stannade 2026-10-22 innan något hann hämtas. Hämta underlag igen.')
    expect(early).toContain('de 12 importerade verifikaten finns i bokföringen men saknar underlag')
    const licence = page({ ...stopped, licenseMissing: true })
    expect(licence).toContain('Hämtningen av underlag stannade 2026-10-22: Fortnox nekade åtkomst eftersom en licens saknas eller inte är aktiv. Kontrollera integrations- eller applicensen i Fortnox och hämta sedan underlag igen.')
    expect(licence).toContain('kan du lägga underlagen på verifikaten som filer')
    expect(licence).not.toContain('0 av 0')
    expect(page({ ...stopped, licenseMissing: true }, 'en')).toContain('Fortnox refused access because a licence is missing or inactive.')
    // Midway it still says how far it got.
    const midway = { ...stopped, scanned: 40, total: 100, nextCursor: 'file-40' }
    expect(page(midway)).toContain('stannade 2026-10-22 vid 40 av 100.')
    expect(page({ ...midway, licenseMissing: true })).toContain('stannade 2026-10-22 vid 40 av 100: Fortnox nekade åtkomst')
    expect(page({ ...midway, licenseMissing: true }, 'en')).toContain('stopped 2026-10-22 at 40 of 100: Fortnox refused access')
  })

  it('says nothing for another provider\'s connection, or without the field', () => {
    expect(render({ ...status(true, [BOKIO_CONSENT]), underlagNotFetched: { provider: 'fortnox', vouchers: 1240 } }))
      .not.toContain('har inte hämtats')
    expect(render(status(true))).not.toContain('har inte hämtats')
  })
})

// The run saved which files had no verifikat here, but the page only said how
// many, and each one had to be looked up by hand in Fortnox.
describe('ProviderStep, a finished underlag run that left files out', () => {
  const T = sv.extensions
  const RUN = {
    provider: 'fortnox',
    startedAt: '2026-10-22T17:30:00Z',
    updatedAt: '2026-10-22T17:50:20Z',
    complete: true,
    total: 40,
    scanned: 40,
    linked: 37,
    skipped: 0,
    unmatched: 3,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [
      { uploadId: 'file-2', voucher: 'C32', date: '2022-09-01', reason: 'no_verifikat' as const, fileName: 'hotell.pdf' },
      { uploadId: 'file-1', voucher: 'C31', date: '2022-09-01', reason: 'no_verifikat' as const },
      { uploadId: 'si:112:file-3', voucher: '(supplier invoice 112)', date: '', reason: 'no_voucher_ref' as const },
    ],
    unreachableSources: [],
    nextCursor: null,
    stalled: false,
  }
  /** The page's text, without markup or the empty comments React puts between values. */
  const text = (html: string) => html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '\n').replace(/\n+/g, '\n')

  it('names each file by its verifikat and year, under the reason it was left out', () => {
    const page = text(render({ ...status(true), latestDocumentImport: RUN }))
    expect(page).toContain(T.ext_arcim_documents_last_run_unmatched_show)
    expect(page).toContain([
      T.ext_arcim_documents_unmatched_no_verifikat.replace('{provider}', 'Fortnox'),
      'Verifikat C31, året från 2022-09-01',
      'Verifikat C32, året från 2022-09-01, hotell.pdf',
    ].join('\n'))
    expect(page).toContain([
      T.ext_arcim_documents_unmatched_no_voucher_ref.replace('{provider}', 'Fortnox'),
      'Leverantörsfaktura 112 i Fortnox',
    ].join('\n'))
    expect(page).not.toContain('supplier invoice')
    expect(page).not.toContain(T.ext_arcim_documents_last_run_failed_show)
  })

  it('says how many more there are than the run saved', () => {
    const page = text(render({ ...status(true), latestDocumentImport: { ...RUN, unmatched: 27 } }))
    expect(page).toContain(T.ext_arcim_documents_failed_more.replace('{count}', '24'))
  })

  it('names the unmatched and the failed files apart', () => {
    const page = text(render({
      ...status(true),
      latestDocumentImport: {
        ...RUN,
        failed: 1,
        failedSamples: [{ uploadId: 'file-9', kind: 'voucher' as const, label: 'B2', date: '2023-01-05', journalEntryId: 'je-2' }],
      },
    }))
    expect(page).toContain(T.ext_arcim_documents_last_run_unmatched_show)
    expect(page).toContain(T.ext_arcim_documents_last_run_failed_show)
  })

  // Invoices Fortnox answers "have moved" read as "kunde inte hämtas", under a
  // button to fetch them again, which brings none of them.
  describe('customer invoices the provider will not hand out as PDF', () => {
    const MOVED = 'Din fakturahantering har flyttat. Kontakta oss.'
    const REFUSED = {
      ...RUN,
      unmatched: 0,
      unmatchedSamples: [],
      failed: 401,
      failedSamples: [
        { uploadId: 'ci:1', kind: 'customer_invoice' as const, label: '1042', date: '2016-09-30', journalEntryId: null, refused: true as const },
        { uploadId: 'file-9', kind: 'voucher' as const, label: 'B2', date: '2023-01-05', journalEntryId: 'je-2' },
      ],
      refused: 400,
      refusedAnswers: [{ status: 400, code: '2005057', message: MOVED, count: 400 }],
    }

    it('says so apart from the files a new run can bring, with what to do and what Fortnox answered', () => {
      const page = text(render({ ...status(true), latestDocumentImport: REFUSED }))
      expect(page).toContain('Kom inte med: 400 kundfakturor som Fortnox inte lämnar ut som PDF, 1 kunde inte hämtas.')
      expect(page).toContain('Fakturorna finns här, men utan PDF, och det hjälper inte att hämta igen. Spara PDF:erna från Fortnox, eller be Fortnox om dem, innan du säger upp Fortnox.')
      expect(page).toContain([
        'Visa vilka kundfakturor och vad Fortnox svarade',
        `Fortnox svarade för 400 fakturor: ${MOVED}`,
        'Kundfaktura 1042, 2016-09-30',
        'och 399 till',
      ].join('\n'))
      expect(page).toContain([T.ext_arcim_documents_last_run_failed_show, 'Verifikat B2, 2023-01-05'].join('\n'))
    })

    it('shows the names alone when the provider gave no sentence, and nothing it does not know', () => {
      const silent = { ...REFUSED, failed: 1, refused: 1, refusedAnswers: [{ status: 400, code: 'operation-not-allowed', message: null, count: 1 }] }
      const named = text(render({ ...status(true), latestDocumentImport: silent }))
      expect(named).toContain('Kom inte med: 1 kundfaktura som Fortnox inte lämnar ut som PDF.')
      expect(named).toContain('Fakturan finns här, men utan PDF, och det hjälper inte att hämta igen. Spara PDF:en från Fortnox')
      expect(named).toContain([T.ext_arcim_documents_refused_copies_show, 'Kundfaktura 1042, 2016-09-30'].join('\n'))
      // Refused before the names were marked: neither a name nor an answer to show.
      const unnamed = text(render({ ...status(true), latestDocumentImport: { ...silent, failedSamples: undefined } }))
      expect(unnamed).toContain('1 kundfaktura som Fortnox inte lämnar ut som PDF')
      expect(unnamed).not.toContain(T.ext_arcim_documents_refused_copies_show)
    })

    it('says the same in English', () => {
      const page = text(render({ ...status(true), latestDocumentImport: REFUSED }, 'en'))
      expect(page).toContain('Not included: 400 customer invoices Fortnox will not hand out as PDF, 1 could not be fetched.')
      expect(page).toContain(`Fortnox answered for 400 invoices: ${MOVED}`)
    })
  })

  it('says apart which files are empty in Bokio, and that no new run brings them', () => {
    const run = {
      ...RUN,
      provider: 'bokio',
      unmatched: 0,
      unmatchedSamples: [],
      failed: 90,
      failedSamples: [
        { uploadId: 'u-1', kind: 'voucher' as const, label: 'V268', date: '2023-12-12', journalEntryId: 'je-1', empty: true as const },
        { uploadId: 'u-2', kind: 'voucher' as const, label: 'V7', date: '2023-01-05', journalEntryId: 'je-2' },
      ],
      empty: 89,
    }
    const page = text(render({ ...status(true, [{ ...FORTNOX_CONSENT, provider: 'bokio' }]), latestDocumentImport: run }))
    expect(page).toContain('Kom inte med: 89 tomma filer i Bokio, 1 kunde inte hämtas.')
    expect(page).toContain('Bokio har inget innehåll i dem, så det finns inget att hämta.')
    expect(page).toContain([T.ext_arcim_documents_empty_show, 'Verifikat V268, 2023-12-12', 'och 88 till'].join('\n'))
    expect(page).toContain([T.ext_arcim_documents_last_run_failed_show, 'Verifikat V7, 2023-01-05'].join('\n'))
    expect(text(render({ ...status(true, [{ ...FORTNOX_CONSENT, provider: 'bokio' }]), latestDocumentImport: run }, 'en'))).toContain(
      'Not included: 89 empty files in Bokio, 1 could not be fetched.',
    )
  })

  it('shows no list for a run that left nothing out', () => {
    const page = text(render({ ...status(true), latestDocumentImport: { ...RUN, unmatched: 0, unmatchedSamples: [] } }))
    expect(page).not.toContain(T.ext_arcim_documents_last_run_unmatched_show)
  })

  it('says the same in English', () => {
    const page = text(render({ ...status(true), latestDocumentImport: RUN }, 'en'))
    expect(page).toContain('Voucher C31, the year from 2022-09-01')
  })
})

/**
 * A company that moved with the unpaid supplier invoices only had no way to
 * the paid ones but running the whole migration again, while the onboarding
 * says they can be fetched later under Import och flytt. The Fortnox row
 * fetches them now.
 */
describe('paid supplier invoices that never came with the move', () => {
  const left = sv.extensions.ext_arcim_paid_supplier_invoices_left
  const fetchThem = sv.extensions.ext_arcim_paid_supplier_invoices_fetch
  const offered = (connectionStatus: ConnectionStatus) =>
    renderToString(createElement(IntlProvider, { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' }, createElement(ProviderStep, {
      onSelect: () => {},
      onResync: () => {},
      onFetchDocuments: () => {},
      onFetchPaidSupplierInvoices: async () => null,
      onDisconnect: () => {},
      connectionStatus,
      isLoadingStatus: false,
    })))

  it('says where they are and offers to fetch them on the Fortnox row', () => {
    const html = offered({ ...status(true), paidSupplierInvoicesToFetch: true })
    expect(html).toContain(left)
    expect(html).toContain(fetchThem)
  })

  it('offers nothing once they are in, before a ledger import, or for another system', () => {
    for (const connectionStatus of [
      { ...status(true), paidSupplierInvoicesToFetch: false },
      status(true),
      { ...status(false), paidSupplierInvoicesToFetch: true },
      { ...status(true, [BOKIO_CONSENT]), paidSupplierInvoicesToFetch: true },
    ]) expect(offered(connectionStatus)).not.toContain(fetchThem)
  })

  it('does not call the key unused beside the offer that needs it', () => {
    const idle = status(true, [{ ...FORTNOX_CONSENT, keyUse: 'idle' }])
    expect(offered(idle)).toContain(sv.extensions.ext_arcim_key_remove)
    expect(offered({ ...idle, paidSupplierInvoicesToFetch: true })).not.toContain(sv.extensions.ext_arcim_key_remove)
  })

  it('starts the register job for the supplier invoices alone, the paid ones included', () => {
    const source = readFileSync(resolve(__dirname, '../ArcimMigrationWorkspace.tsx'), 'utf8')
    const start = source.slice(source.indexOf('const handleFetchPaidSupplierInvoices ='))
    expect(start).toContain("JSON.stringify({ consentId: existingConsentId, resources: ['supplierInvoices'], allSupplierInvoices: true })")
    expect(source).toContain('onFetchPaidSupplierInvoices={handleFetchPaidSupplierInvoices}')
  })
})
