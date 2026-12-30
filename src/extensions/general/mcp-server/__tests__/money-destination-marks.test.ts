/**
 * Every MCP input that changes where money goes carries the
 * `accounted/money_destination` mark (../money-destination.ts), so a partner
 * building on the tools learns of a new one from the tool definition.
 *
 * The guard: an input of a write tool whose name looks like bank details, a
 * payee, a payout or a paid-from account is either marked or exempted below
 * with the reason it changes no destination. A new such input fails here
 * until someone decides which. `account_number` alone is a BAS account
 * (create_voucher's lines), so it counts only beside a bank-shaped sibling.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn().mockResolvedValue({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: [...actual.ALL_SCOPES],
      apiKeyId: 'key-1',
      apiKeyName: 'Test key',
      mode: 'live',
    }),
    createServiceClientNoCookies: vi.fn(() => ({})),
  }
})

import { deriveToolMeta, handleMcpRequest, isDefaultCatalogTool, tools } from '../server'
import { isReadOnlyTool } from '../tool-effects'
import { MONEY_DESTINATION_FIELDS, MONEY_DESTINATION_META_KEY } from '../money-destination'

const MONEY_SHAPED =
  /bank|giro|iban|(^|_)bic($|_)|swift|clearing|swish|payee|payout|beneficiar|creditor|debtor|cash_account|payment_account|skattekonto|pay(ment)?_link|pa(y|id)_(from|to)($|_)/
const ACCOUNT_NUMBER = /account_number$/

/** Reviewed: inputs shaped like a money destination that change none. */
const EXEMPT: Record<string, Record<string, string>> = {
  // Bookkeeping: where money that already moved is booked, or whose rows a step touches.
  gnubok_mark_invoice_as_paid: { payment_account: 'books the 19xx account the money landed on' },
  gnubok_mark_supplier_invoice_as_paid: { payment_account: 'books the account a payment already made came from' },
  gnubok_match_transaction_to_invoice: { overpayment_account: 'books an overpayment on a BAS account' },
  gnubok_record_expense_payout: {
    cash_account: 'books a payout already made',
    payout_date: 'books a payout already made',
  },
  gnubok_match_batch_allocate: { rot_rut_payouts: 'books a ROT/RUT payout Skatteverket already made' },
  gnubok_book_skattekonto_row: { skattekonto_transaction_id: 'books a skattekonto row' },
  gnubok_book_skattekonto_rows: { skattekonto_transaction_ids: 'books skattekonto rows' },
  gnubok_change_bank_ledgers: { 'accounts[].cash_account_id': 'moves a bank account to another 19xx ledger account' },
  gnubok_update_pos_settings: { 'settings.tender_accounts.swish': 'the BAS account Swish sales are booked on' },
  gnubok_bulk_ignore_transactions: { cash_account_id: 'whose bank rows are ignored' },
  gnubok_create_transactions: { 'transactions[].bank_connection_id': 'the bank connection a recorded row belongs to' },
  gnubok_undo_bank_import: { bank_file_import_id: 'the import to undo' },
  // Names no account.
  gnubok_update_cash_account: { cash_account_id: 'the account being edited; its marked fields are what change it' },
  gnubok_update_company_settings: {
    swedbank_signer_id: 'the Swedbank signer id written into payment files',
    swedbank_corporate_pay_id: 'the Swedbank agreement id written into payment files',
    invoice_show_bankgiro: 'shows or hides a bankgiro already set',
    invoice_show_plusgiro: 'shows or hides a plusgiro already set',
    invoice_show_swish: 'shows or hides a Swish number already set',
    invoice_payment_links_enabled: "turns on pay links from the company's own connected payment provider",
  },
  gnubok_create_supplier_payment_batch: {
    expected_payees: 'a lock: refuses the batch when a payee changed after the dry run',
    'expected_payees[].payee_fingerprint': 'a lock: refuses the batch when a payee changed after the dry run',
  },
  gnubok_prepare_payments: { skattekonto: "pays Skatteverket's bankgiro with the company's own OCR number; neither is an input" },
  gnubok_approve_payment_orders: {
    'expected_orders[].cash_account_id': 'a lock: refuses the approval when an order\'s paying account changed after staging',
  },
  gnubok_request_payment_approval: {
    'expected_orders[].cash_account_id': 'a lock: refuses the approval when an order\'s paying account changed after staging',
    'expected_orders[].payee_name': 'a lock: refuses the approval when an order\'s payee changed after staging',
    'expected_orders[].payee_account': 'a lock: refuses the approval when an order\'s account changed after staging',
  },
  gnubok_bank_feed_connect_link: {
    bic: 'the bank whose transactions are read',
    bank_name: 'the bank as named in the mail',
  },
}

type Schema = Record<string, unknown>
interface Field {
  path: string
  name: string
  siblings: string[]
}

/** Every property of an input schema, nested ones as dotted paths (`a[]` for array items, `a.*` for map values). */
function inputFields(schema: unknown, path = '', out: Field[] = []): Field[] {
  if (!schema || typeof schema !== 'object') return out
  const s = schema as Schema
  const props = s.properties as Record<string, unknown> | undefined
  if (props) {
    const names = Object.keys(props)
    for (const name of names) {
      const p = path ? `${path}.${name}` : name
      out.push({ path: p, name, siblings: names.filter((n) => n !== name) })
      inputFields(props[name], p, out)
    }
  }
  if (s.items) inputFields(s.items, `${path}[]`, out)
  if (s.additionalProperties && typeof s.additionalProperties === 'object') {
    inputFields(s.additionalProperties, `${path}.*`, out)
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const branches = s[key]
    if (Array.isArray(branches)) for (const branch of branches) inputFields(branch, path, out)
  }
  return out
}

function moneyShaped(field: Field): boolean {
  if (MONEY_SHAPED.test(field.name)) return true
  return ACCOUNT_NUMBER.test(field.name) && field.siblings.some((n) => MONEY_SHAPED.test(n))
}

/** A marked path covers itself and everything inside it. */
function covered(path: string, marks: readonly string[]): boolean {
  return marks.some((m) => path === m || path.startsWith(`${m}.`) || path.startsWith(`${m}[]`))
}

const byName = new Map(tools.map((t) => [t.name, t]))

describe('money destination marks', () => {
  it('marks or exempts every money-shaped input of a write tool', () => {
    const unreviewed: string[] = []
    for (const t of tools) {
      if (isReadOnlyTool(t)) continue
      const marks = MONEY_DESTINATION_FIELDS[t.name] ?? []
      const exempt = EXEMPT[t.name] ?? {}
      const seen = new Set<string>()
      for (const field of inputFields(t.inputSchema)) {
        if (seen.has(field.path) || !moneyShaped(field)) continue
        seen.add(field.path)
        if (covered(field.path, marks) || exempt[field.path]) continue
        unreviewed.push(`${t.name}: ${field.path}`)
      }
    }
    expect(
      unreviewed,
      'Mark each input in ../money-destination.ts when it changes where money goes (a payee, the account paid from or to, a payout account), else exempt it here with the reason it does not.',
    ).toEqual([])
  })

  it('marks only inputs that exist, on write tools', () => {
    for (const [name, marks] of Object.entries(MONEY_DESTINATION_FIELDS)) {
      const t = byName.get(name)
      expect(t, `${name} is not a tool`).toBeDefined()
      if (!t) continue
      expect(isReadOnlyTool(t), `${name} is read-only: it moves no money`).toBe(false)
      const paths = new Set(inputFields(t.inputSchema).map((f) => f.path))
      for (const mark of marks) expect(paths.has(mark), `${name}.${mark} is not an input`).toBe(true)
    }
  })

  it('exempts only money-shaped inputs that exist and are not marked', () => {
    for (const [name, exempt] of Object.entries(EXEMPT)) {
      const t = byName.get(name)
      expect(t, `${name} is not a tool`).toBeDefined()
      if (!t) continue
      const fields = new Map(inputFields(t.inputSchema).map((f) => [f.path, f]))
      for (const [path, reason] of Object.entries(exempt)) {
        const field = fields.get(path)
        expect(field, `${name}.${path} is not an input`).toBeDefined()
        expect(field && moneyShaped(field), `${name}.${path} is not money-shaped: drop the exemption`).toBe(true)
        expect(covered(path, MONEY_DESTINATION_FIELDS[name] ?? []), `${name}.${path} is both marked and exempt`).toBe(false)
        expect(reason.length, `${name}.${path} needs a reason`).toBeGreaterThan(0)
      }
    }
  })

  it('derives the mark from the registry, and nowhere else', () => {
    for (const t of tools) {
      expect(deriveToolMeta(t)?.[MONEY_DESTINATION_META_KEY], t.name).toEqual(MONEY_DESTINATION_FIELDS[t.name])
    }
  })

  it('serves the mark in tools/list and in search_tools detail "full"', async () => {
    const call = async (method: string, params?: Record<string, unknown>) => {
      const url = new URL('http://localhost:3000/api/extensions/ext/mcp-server/mcp')
      url.searchParams.set('tool_namespace', 'accounted')
      const res = await handleMcpRequest(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
        }),
      )
      return ((await res.json()) as { result: Record<string, unknown> }).result
    }
    type Listed = { name: string; _meta?: Record<string, unknown> }

    const listed = (await call('tools/list')).tools as Listed[]
    const marked = Object.keys(MONEY_DESTINATION_FIELDS).filter((name) => isDefaultCatalogTool(byName.get(name)!))
    expect(marked.length).toBeGreaterThan(0)
    for (const name of marked) {
      const tool = listed.find((t) => t.name === name.replace(/^gnubok_/, 'accounted_'))
      expect(tool?._meta?.[MONEY_DESTINATION_META_KEY], name).toEqual(MONEY_DESTINATION_FIELDS[name])
    }

    const searched = await call('tools/call', {
      name: 'accounted_search_tools',
      arguments: { query: 'update supplier', detail: 'full', limit: 50 },
    })
    const hits = (searched.structuredContent as { tools: Listed[] }).tools
    const hit = hits.find((t) => t.name === 'accounted_update_supplier')
    expect(isDefaultCatalogTool(byName.get('gnubok_update_supplier')!)).toBe(false)
    expect(hit?._meta?.[MONEY_DESTINATION_META_KEY]).toEqual(MONEY_DESTINATION_FIELDS.gnubok_update_supplier)
  })
})
