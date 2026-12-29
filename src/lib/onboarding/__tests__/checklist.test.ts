import { describe, expect, it } from 'vitest'
import {
  attGoraEmptyState,
  booksVerdict,
  canRecordInitialSetup,
  hasBankFeed,
  checklistNumbers,
  claudeConnectorLink,
  mcpServerUrl,
  sideDoorServerUrl,
  SIDE_DOORS,
  completionPatchBody,
  newBusinessPatchBody,
  vatDeadlineLine,
  RECEIPT_UPLOAD_SOURCES,
  SKIPPABLE_SETUP_STEPS,
  skippedSetupSteps,
} from '../checklist'

describe('vatDeadlineLine', () => {
  it('returns null when the company is not VAT-registered', () => {
    expect(
      vatDeadlineLine({ vatRegistered: false, momsPeriod: 'quarterly', nextVatDueDate: '2026-11-12' })
    ).toBeNull()
    expect(
      vatDeadlineLine({ vatRegistered: null, momsPeriod: null, nextVatDueDate: null })
    ).toBeNull()
  })

  it('flags the silent zero-deadline misconfiguration when moms_period is unset', () => {
    expect(
      vatDeadlineLine({ vatRegistered: true, momsPeriod: null, nextVatDueDate: null })
    ).toEqual({ kind: 'missing_period' })
    // Even with a stray row, an unset period is still a misconfiguration to surface.
    expect(
      vatDeadlineLine({ vatRegistered: true, momsPeriod: undefined, nextVatDueDate: '2026-11-12' })
    ).toEqual({ kind: 'missing_period' })
  })

  it('returns the due date when registered with a period and an upcoming row', () => {
    expect(
      vatDeadlineLine({ vatRegistered: true, momsPeriod: 'quarterly', nextVatDueDate: '2026-11-12' })
    ).toEqual({ kind: 'date', dueDate: '2026-11-12' })
  })

  it('says nothing when a period is set but no upcoming row surfaced', () => {
    expect(
      vatDeadlineLine({ vatRegistered: true, momsPeriod: 'yearly', nextVatDueDate: null })
    ).toBeNull()
  })
})

describe('checklistNumbers', () => {
  it('numbers all five steps when both extensions are on', () => {
    expect(checklistNumbers({ hasSkatteverket: true, hasInbox: true, hasAssistant: true })).toEqual({
      count: 5,
      skv: 3,
      receipts: 4,
      assistant: 5,
    })
  })

  it('collapses to four steps without the inbox extension', () => {
    expect(checklistNumbers({ hasSkatteverket: true, hasInbox: false, hasAssistant: true })).toEqual({
      count: 4,
      skv: 3,
      receipts: 4,
      assistant: 4,
    })
  })

  it('collapses to four steps without the skatteverket extension', () => {
    expect(checklistNumbers({ hasSkatteverket: false, hasInbox: true, hasAssistant: true })).toEqual({
      count: 4,
      skv: 3,
      receipts: 3,
      assistant: 4,
    })
  })

  it('collapses to three steps with neither extension', () => {
    expect(checklistNumbers({ hasSkatteverket: false, hasInbox: false, hasAssistant: true })).toEqual({
      count: 3,
      skv: 3,
      receipts: 3,
      assistant: 3,
    })
  })

  // A deployment that cannot run the assistant (#2204) drops the Claude step:
  // the title counts one step fewer, the other ordinals stay put.
  it('drops the assistant step from the count without moving the other ordinals', () => {
    expect(checklistNumbers({ hasSkatteverket: true, hasInbox: true, hasAssistant: false })).toEqual({
      count: 4,
      skv: 3,
      receipts: 4,
      assistant: 5,
    })
    expect(checklistNumbers({ hasSkatteverket: false, hasInbox: false, hasAssistant: false })).toEqual({
      count: 2,
      skv: 3,
      receipts: 3,
      assistant: 3,
    })
  })
})

describe('completionPatchBody', () => {
  it('keeps a recorded path out of the body', () => {
    expect(completionPatchBody('bank')).toEqual({ completed: true })
    expect(completionPatchBody('fresh')).toEqual({ completed: true })
  })

  it('records migration when no path was chosen, so the route accepts completion', () => {
    // Skipped the books question, then imported: step 1 is only done via an
    // import in that state. Without a path the route answers 400 and the
    // completion effect used to retry it forever.
    expect(completionPatchBody(null)).toEqual({ completed: true, path: 'migration' })
  })
})

describe('newBusinessPatchBody', () => {
  it('keeps a closed Kom igång closed the way it was: the route reopens it when a path is chosen', () => {
    expect(newBusinessPatchBody(false)).toEqual({ path: 'fresh', dismissed: true })
    expect(newBusinessPatchBody(true)).toEqual({ path: 'fresh', completed: true })
  })
})

describe('mcpServerUrl', () => {
  it('builds the namespaced URL with the client marker and no auth flag by default', () => {
    expect(mcpServerUrl({ origin: 'https://app.testbrand.example', client: 'cursor' })).toBe(
      'https://app.testbrand.example/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted&client=cursor',
    )
  })

  it('appends auth=required when eagerAuth is set', () => {
    const url = new URL(mcpServerUrl({ origin: 'http://localhost:3000', client: 'grok', eagerAuth: true }))
    expect(url.searchParams.get('tool_namespace')).toBe('accounted')
    expect(url.searchParams.get('client')).toBe('grok')
    expect(url.searchParams.get('auth')).toBe('required')
  })
})

describe('sideDoorServerUrl', () => {
  it('lists chatgpt then grok', () => {
    expect(SIDE_DOORS).toEqual(['chatgpt', 'grok'])
  })

  it('gives Grok the eager-auth flag: its dialog reads a 200 probe as "no auth" and never starts OAuth', () => {
    const url = new URL(sideDoorServerUrl({ origin: 'https://app.testbrand.example', door: 'grok' }))
    expect(url.searchParams.get('client')).toBe('grok')
    expect(url.searchParams.get('auth')).toBe('required')
  })

  it('keeps ChatGPT on the lazy URL', () => {
    const url = new URL(sideDoorServerUrl({ origin: 'https://app.testbrand.example', door: 'chatgpt' }))
    expect(url.searchParams.get('client')).toBe('chatgpt')
    expect(url.searchParams.get('auth')).toBeNull()
  })
})

describe('claudeConnectorLink', () => {
  it('builds the claude.ai deep link with namespace, client marker and eager-auth flag, from the page origin', () => {
    const link = claudeConnectorLink({ origin: 'https://app.testbrand.example', appName: 'Testbrand' })
    expect(link).toBe(
      'https://claude.ai/customize/connectors?modal=add-custom-connector' +
        '&connectorName=Testbrand' +
        '&connectorUrl=https%3A%2F%2Fapp.testbrand.example%2Fapi%2Fextensions%2Fext%2Fmcp-server%2Fmcp%3Ftool_namespace%3Daccounted%26client%3Dclaude-connector%26auth%3Drequired',
    )
  })

  it('matches the Settings → API & MCP button shape (tool_namespace + client=claude-connector + auth=required)', () => {
    const link = claudeConnectorLink({ origin: 'http://localhost:3000', appName: 'Bokföring AB' })
    const url = new URL(link)
    expect(url.searchParams.get('connectorName')).toBe('Bokföring AB')
    const server = new URL(url.searchParams.get('connectorUrl') ?? '')
    expect(server.origin).toBe('http://localhost:3000')
    expect(server.pathname).toBe('/api/extensions/ext/mcp-server/mcp')
    expect(server.searchParams.get('tool_namespace')).toBe('accounted')
    expect(server.searchParams.get('client')).toBe('claude-connector')
    // Without this flag claude.ai's Add-custom-connector dialog pre-fills
    // Authentication "None" (the lazy handshake answers 200) and the sign-in
    // never opens.
    expect(server.searchParams.get('auth')).toBe('required')
  })
})

describe('canRecordInitialSetup', () => {
  // Mirrors the database: company_settings is writable by owner/admin only
  // (user_is_company_admin). tests/pg/company-settings-admin-gate.pg.test.ts
  // pins the database half.
  it('lets owner and admin record the setup state', () => {
    expect(canRecordInitialSetup('owner')).toBe(true)
    expect(canRecordInitialSetup('admin')).toBe(true)
  })

  it('does not offer the write to member or viewer: their steps are navigation only', () => {
    expect(canRecordInitialSetup('member')).toBe(false)
    expect(canRecordInitialSetup('viewer')).toBe(false)
  })

  it('answers true without a role (no CompanyProvider): the route stays the enforcement', () => {
    expect(canRecordInitialSetup(null)).toBe(true)
    expect(canRecordInitialSetup(undefined)).toBe(true)
  })

  it('does not trust an unknown role string', () => {
    expect(canRecordInitialSetup('superuser')).toBe(false)
  })
})

describe('skippedSetupSteps', () => {
  const companyA = '11111111-1111-4111-8111-111111111111'
  const companyB = '22222222-2222-4222-8222-222222222222'

  it('is empty without ui_state or without an entry for the company', () => {
    expect(skippedSetupSteps(null, companyA)).toEqual([])
    expect(skippedSetupSteps({}, companyA)).toEqual([])
    expect(skippedSetupSteps({ setup_skipped: { [companyB]: ['receipts'] } }, companyA)).toEqual([])
  })

  it('returns the company entry in step order and drops unknown ids', () => {
    expect(
      skippedSetupSteps({ setup_skipped: { [companyA]: ['claude', 'books', 'receipts', 'nope'] } }, companyA),
    ).toEqual(['receipts', 'claude'])
  })

  it('never lets books or bank be skipped', () => {
    expect(SKIPPABLE_SETUP_STEPS).not.toContain('books')
    expect(SKIPPABLE_SETUP_STEPS).not.toContain('bank')
  })
})

describe('RECEIPT_UPLOAD_SOURCES', () => {
  it('counts what a person put in, never migrated (api) or generated (system) documents', () => {
    expect(RECEIPT_UPLOAD_SOURCES).toContain('file_upload')
    expect(RECEIPT_UPLOAD_SOURCES).toContain('camera')
    expect(RECEIPT_UPLOAD_SOURCES).not.toContain('api')
    expect(RECEIPT_UPLOAD_SOURCES).not.toContain('system')
  })
})

describe('hasBankFeed', () => {
  it('is true with an active bank connection, even before any row has arrived', () => {
    expect(hasBankFeed({ activeBankConnections: 1, transactionCount: 0 })).toBe(true)
  })

  it('is true when rows arrived another way, such as a bank file', () => {
    expect(hasBankFeed({ activeBankConnections: 0, transactionCount: 12 })).toBe(true)
  })

  it('is false when no connection is active and no row has ever arrived', () => {
    expect(hasBankFeed({ activeBankConnections: 0, transactionCount: 0 })).toBe(false)
  })
})

describe('booksVerdict', () => {
  it('says the bookkeeping is running only once something is booked here', () => {
    expect(booksVerdict({ bookedHere: true, hasBankFeed: false })).toBe('running')
    expect(booksVerdict({ bookedHere: true, hasBankFeed: true })).toBe('running')
  })

  it('says it is not when nothing is booked and no bank row can arrive, and claims nothing while rows can', () => {
    expect(booksVerdict({ bookedHere: false, hasBankFeed: false })).toBe('not_started')
    expect(booksVerdict({ bookedHere: false, hasBankFeed: true })).toBeNull()
  })
})

describe('attGoraEmptyState', () => {
  it('points at the getting-started steps while they are open and nothing is booked', () => {
    expect(attGoraEmptyState({ emptyLedger: true, noBankFeed: false })).toBe('new_ledger')
    // The open steps carry the bank step themselves, so they win.
    expect(attGoraEmptyState({ emptyLedger: true, noBankFeed: true })).toBe('new_ledger')
  })

  it('never says all done to a company that has nothing booked and no bank row on its way', () => {
    expect(attGoraEmptyState({ emptyLedger: false, noBankFeed: true })).toBe('no_bank_feed')
  })

  it('says all done once the list is empty and rows can arrive', () => {
    expect(attGoraEmptyState({ emptyLedger: false, noBankFeed: false })).toBe('all_done')
  })
})
