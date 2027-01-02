/**
 * Tests for the pending-operations approval-queue widget: registration,
 * resource serving, tool wiring, and namespace projection. Does NOT re-test
 * approve/reject semantics (covered by pending-operations-tools tests);
 * only the widget plumbing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PROPOSALS_PLACE, PROPOSALS_PLACE_SV } from '@/lib/pending-operations/proposals-place'
import { tools } from '../server'
import { uiWidgets, findUiWidget } from '../widgets'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn().mockResolvedValue({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: ['pending_operations:read'],
    }),
    // Fully-chainable, awaitable proxy resolving to empty data: satisfies
    // both loadAtomsAsSkills and the pending_operations list query without
    // hand-enumerating each chain.
    createServiceClientNoCookies: vi.fn(() => {
      const makeChain = (): unknown =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === 'then') {
                return (resolve: (v: unknown) => void) => resolve({ data: [], error: null, count: 0 })
              }
              return () => makeChain()
            },
          },
        )
      const membershipChain: unknown = new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === 'then') {
              return (resolve: (v: unknown) => void) =>
                resolve({
                  data: {
                    company_id: '11111111-1111-4111-8111-111111111111',
                    role: 'owner',
                  },
                  error: null,
                })
            }
            return () => membershipChain
          },
        }
      )
      return {
        from: (table: string) => (table === 'company_members' ? membershipChain : makeChain()),
      }
    }),
  }
})

import { handleMcpRequest } from '../server'
import { validateApiKey } from '@/lib/auth/api-keys'

function mcpRequest(method: string, params?: Record<string, unknown>, namespace?: 'accounted'): Request {
  const url = new URL('http://localhost:3000/api/extensions/ext/mcp-server/mcp')
  if (namespace) url.searchParams.set('tool_namespace', namespace)
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

async function parseResult(response: Response) {
  const json = await response.json()
  return json.result
}

describe('Pending operations widget', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('widget registration', () => {
    it('registers the pending-operations widget in uiWidgets', () => {
      const widget = findUiWidget('ui://pending-operations/app.html')
      expect(widget).toBeDefined()
      expect(widget?.name).toBe('Pending Operations')
      expect(widget?.html).toContain('<!DOCTYPE html>')
      expect(widget?.html).toContain('Att godkänna')
    })

    it('uiWidgets contains all three widgets', () => {
      const uris = uiWidgets.map((w) => w.uri)
      expect(uris).toContain('ui://receipt-matcher/app.html')
      expect(uris).toContain('ui://vat-review/app.html')
      expect(uris).toContain('ui://pending-operations/app.html')
    })

    it('times out stranded RPCs so a silent host cannot freeze a row', () => {
      const widget = findUiWidget('ui://pending-operations/app.html')!
      expect(widget.html).toContain('RPC_TIMEOUT_MS')
      expect(widget.html).toContain('clearTimeout(timer)')
    })

    it('names a proposal by its number as Accounted does, and says nothing for a row without one', () => {
      const widget = findUiWidget('ui://pending-operations/app.html')!
      const source = widget.html.match(/function numberLabel\(op\) \{[\s\S]*?\n {2}\}/)?.[0]
      expect(source).toBeDefined()
      const numberLabel = new Function(`${source}; return numberLabel`)() as (op: unknown) => string
      expect(numberLabel({ operation_number: 128 })).toBe('Förslag 128 · ')
      expect(numberLabel({})).toBe('')
      expect(numberLabel({ operation_number: null })).toBe('')
      expect(numberLabel({ operation_number: '128' })).toBe('')
      // In the row's second line, before the type and who proposed it.
      expect(widget.html).toContain(`'<div class="op-type">' + numberLabel(op) + esc(op.operation_type || '')`)
    })

    it("names the button for what it does to a supplier invoice, as Accounted does", () => {
      const source = findUiWidget('ui://pending-operations/app.html')!.html.match(/function approveLabel\(op\) \{[\s\S]*?\n {2}\}/)?.[0]
      const approveLabel = new Function(`${source}; return approveLabel`)() as (op: unknown) => string
      const registers = (will_post_journal_entry?: boolean) => approveLabel({ operation_type: 'create_supplier_invoice_from_inbox', preview_data: { will_post_journal_entry } })
      expect(approveLabel({ operation_type: 'approve_supplier_invoice' })).toBe('Attestera')
      expect([registers(true), registers(false), registers()]).toEqual(['Bokför', 'Registrera', 'Godkänn'])
      expect(approveLabel({ operation_type: 'categorize_transaction', preview_data: { will_post_journal_entry: true } })).toBe('Godkänn')
    })

    it('says where to book anyway when a question is refused here, and nothing after any other refusal', () => {
      const widget = findUiWidget('ui://pending-operations/app.html')!
      const source = widget.html.match(/function whereToAnswer\(result\) \{[\s\S]*?\n {2}\}/)?.[0]
      expect(source).toBeDefined()
      const whereToAnswer = new Function(`${source}; return whereToAnswer`)() as (result: unknown) => string
      const asked = { status: 'failed', error_code: 'VOUCHER_NEEDS_CONFIRMATION', operation_status: 'pending' }
      expect(whereToAnswer(asked)).toBe(` Ska den bokföras ändå: godkänn förslaget i Accounted under ${PROPOSALS_PLACE_SV}.`)
      // A typed verifikat's question closes its proposal: there is nothing left to approve there.
      expect(whereToAnswer({ ...asked, operation_status: 'rejected' })).toBe('')
      expect(whereToAnswer({ ...asked, error_code: 'PERIOD_LOCKED' })).toBe('')
      expect(whereToAnswer({})).toBe('')
      expect(widget.html).toContain(') + whereToAnswer(result));')
    })

    it('the widget calls the approve and reject tools and sends confirmed=true from a click', () => {
      const widget = findUiWidget('ui://pending-operations/app.html')!
      expect(widget.html).toContain('gnubok_approve_pending_operation')
      expect(widget.html).toContain('gnubok_reject_pending_operation')
      // High-risk approvals send confirmed=true only from a person's click,
      // never a default.
      expect(widget.html).toContain('args.confirmed = true')
      expect(widget.html).toContain("risk_level === 'high'")
      // Only what cannot be taken back arms the button for a second click;
      // a booking approves on one.
      expect(widget.html).toContain('isFinal(op) && !op._armed')
      expect(widget.html).toContain('op.cannot_be_undone === true')
      expect(widget.html).not.toContain('O\\u00e5terkallelig enligt BFL')
    })
  })

  describe('gnubok_list_pending_operations wiring', () => {
    it('declares render_ui and points at the pending-operations widget', () => {
      const tool = tools.find((t) => t.name === 'gnubok_list_pending_operations')!
      expect((tool as { uiResourceUri?: string }).uiResourceUri).toBe(
        'ui://pending-operations/app.html'
      )
      const props = (tool.inputSchema as { properties: Record<string, unknown> }).properties
      expect(props.render_ui).toMatchObject({ type: 'boolean' })
      expect(tool.annotations.readOnlyHint).toBe(true)
    })

    it('emits result-level _meta only when render_ui=true', async () => {
      const withUi = await (
        await handleMcpRequest(
          mcpRequest('tools/call', {
            name: 'gnubok_list_pending_operations',
            arguments: { render_ui: true },
          }),
        )
      ).json()
      expect(withUi.result.isError).toBeUndefined()
      // _meta also carries the company echo on every company-scoped call;
      // the UI directive is what this test pins.
      expect(withUi.result._meta).toMatchObject({
        ui: { resourceUri: 'ui://pending-operations/app.html' },
      })

      const withoutUi = await (
        await handleMcpRequest(
          mcpRequest('tools/call', {
            name: 'gnubok_list_pending_operations',
            arguments: {},
          }),
        )
      ).json()
      expect(withoutUi.result.isError).toBeUndefined()
      expect(withoutUi.result._meta?.ui).toBeUndefined()
    })
  })

  // Issue #3408, product decision 2026-10-03: approve is never pre-ticked on
  // the consent page, so the default one-click connection cannot approve or
  // reject. Neither the widget nor the instructions may promise it can.
  describe('a key without pending_operations:approve', () => {
    const withApprove = {
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: ['pending_operations:read', 'pending_operations:approve'],
    }

    async function instructions(): Promise<string> {
      const res = await handleMcpRequest(mcpRequest('initialize', { protocolVersion: '2025-06-18' }))
      return (await parseResult(res)).instructions as string
    }

    it('the list result tells the widget this key cannot approve', async () => {
      const res = await (
        await handleMcpRequest(
          mcpRequest('tools/call', { name: 'gnubok_list_pending_operations', arguments: { render_ui: true } }),
        )
      ).json()
      expect(res.result.isError).toBeUndefined()
      expect(res.result.structuredContent).toMatchObject({ can_approve: false })

      vi.mocked(validateApiKey).mockResolvedValueOnce(withApprove as never)
      const approver = await (
        await handleMcpRequest(
          mcpRequest('tools/call', { name: 'gnubok_list_pending_operations', arguments: { render_ui: true } }),
        )
      ).json()
      expect(approver.result.structuredContent).toMatchObject({ can_approve: true })
    })

    // What its buttons do there: pending-operations-card.test.ts runs the script.
    it('the widget names the place in the app for a list it has no buttons on', () => {
      const html = findUiWidget('ui://pending-operations/app.html')!.html
      expect(html).toContain('canApprove = sc.can_approve !== false')
      expect(html).toContain(`G\\u00f6r det i Accounted under ${PROPOSALS_PLACE_SV}.`)
    })

    it('the instructions send the user to the proposals in the app instead of promising chat approval', async () => {
      const text = await instructions()
      expect(text).toContain('APPROVAL ON THIS CONNECTION')
      expect(text).toContain(`tell the user it waits for them in Accounted under ${PROPOSALS_PLACE}, or at /pending`)
      expect(text).toContain('connect again with Godkänn ticked')
      expect(text).not.toContain('APPROVAL IS A FIRST-CLASS AGENT ACTION')
      expect(text).not.toContain('approves/rejects with a click')
      expect(text).not.toContain('gnubok_approve_pending_operation (after user confirms in chat)')
    })

    it('a key with approve keeps the chat-approval instructions', async () => {
      vi.mocked(validateApiKey).mockResolvedValueOnce(withApprove as never)
      const text = await instructions()
      expect(text).toContain('APPROVAL IS A FIRST-CLASS AGENT ACTION')
      expect(text).toContain('approves/rejects with a click')
      expect(text).not.toContain('APPROVAL ON THIS CONNECTION')
    })
  })

  describe('the expanded row', () => {
    // The widget's own helpers, cut out of its script and run here: the row a
    // click on a title opens shows the reason and the kontering, not raw JSON.
    const helpers = (canApprove = true) => {
      const html = findUiWidget('ui://pending-operations/app.html')!.html
      const source = (name: string) => {
        const start = html.indexOf(`function ${name}(`)
        let depth = 0
        for (let i = html.indexOf('{', start); i < html.length; i++) {
          if (html[i] === '{') depth++
          if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1)
        }
        throw new Error(`no ${name} in the widget`)
      }
      const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const body = ['reviewHtml', 'addedAccounts', 'warnings', 'isPostingLines', 'postingLines', 'money'].map(source).join('\n')
      return new Function('esc', 'canApprove', `${body}\nreturn { reviewHtml, postingLines }`)(esc, canApprove) as {
        reviewHtml: (op: Record<string, unknown>) => string
        postingLines: (data: unknown) => unknown[]
      }
    }

    const bulkBook = {
      agent_reason: 'Apple Store 14 990 kr: datorn är till bolaget.',
      preview_data: {
        tx_sum: -16276,
        lines: [
          { account_number: '5410', account_name: 'Förbrukningsinventarier', debit_amount: 11992, credit_amount: 0 },
          { account_number: '2641', account_name: 'Ingående moms', debit_amount: 4284, credit_amount: 0 },
          { account_number: '1930', account_name: 'Företagskonto', debit_amount: 0, credit_amount: 16276 },
        ],
      },
    }

    it('shows Varför and the kontering the approval posts', () => {
      const out = helpers().reviewHtml(bulkBook)
      expect(out).toContain('Varför')
      expect(out).toContain('Apple Store 14 990 kr: datorn är till bolaget.')
      expect(out).toContain('Kontering')
      expect(out).toContain('5410 Förbrukningsinventarier')
      expect(out).toContain('1930 Företagskonto')
    })

    it('keeps the whole preview one click away and shows the warnings staging added', () => {
      const out = helpers().reviewHtml({
        ...bulkBook,
        preview_data: { ...bulkBook.preview_data, compliance_warning: 'Underlag saknas för 2 transaktioner.' },
      })
      expect(out).toContain('<div class="warn-note">Underlag saknas för 2 transaktioner.</div>')
      expect(out).toContain('<details><summary>Alla uppgifter</summary><pre>')
      expect(out).toContain('"compliance_warning"')
      const vat = helpers().reviewHtml({ ...bulkBook, preview_data: { ...bulkBook.preview_data, vat_warnings: [{ message_sv: 'Momsen avviker.' }] } })
      expect(vat).toContain('Momsen avviker.')
    })

    it('shows the kontering alone when the stager gave no reason', () => {
      const out = helpers().reviewHtml({ preview_data: bulkBook.preview_data })
      expect(out).not.toContain('Varför')
      expect(out).toContain('Kontering')
    })

    it('says which accounts the approval adds to the kontoplan, as the app review does', () => {
      const added = (accounts: string[]) => helpers().reviewHtml({ preview_data: { ...bulkBook.preview_data, will_activate_accounts: accounts } })
      expect(added(['5410'])).toContain('<div>Kontot 5410 Förbrukningsinventarier läggs till i kontoplanen</div>')
      expect(added(['5410', '2641'])).toContain('<div>Kontona 5410 Förbrukningsinventarier, 2641 Ingående moms läggs till i kontoplanen</div>')
      expect(helpers().reviewHtml(bulkBook)).not.toContain('i kontoplanen')
    })

    it('finds lines one level down, the way the app review does', () => {
      expect(helpers().postingLines({ journal_entry: { lines: bulkBook.preview_data.lines } })).toHaveLength(3)
      expect(helpers().postingLines({ lines: [{ note: 'not a kontering row' }] })).toHaveLength(0)
    })

    it('hides nothing behind another click where the click is the only yes: a warning shows, and a preview without lines is open', () => {
      const op = { preview_data: { customer_name: 'Grönfors AB', compliance_warning: 'Org.nr saknas.' } }
      const only = helpers(false).reviewHtml(op)
      expect(only).toContain('<div class="warn-note">Org.nr saknas.</div>')
      expect(only).toContain('<details open><summary>Alla uppgifter</summary><pre>')
      expect(helpers(false).reviewHtml(bulkBook)).toContain('<details><summary>Alla uppgifter</summary>')
    })

    it('falls back to the raw preview when it has neither a reason nor lines', () => {
      const out = helpers().reviewHtml({ preview_data: { customer_name: 'Grönfors AB' } })
      expect(out).toContain('<pre>')
      expect(out).toContain('Grönfors AB')
    })
  })

  describe('protocol: resources/list + resources/read', () => {
    it('lists the widget with the MCP Apps mime type', async () => {
      const res = await handleMcpRequest(mcpRequest('resources/list'))
      const result = await parseResult(res)
      const widget = result.resources.find(
        (r: { uri: string }) => r.uri === 'ui://pending-operations/app.html'
      )
      expect(widget).toMatchObject({
        uri: 'ui://pending-operations/app.html',
        name: 'Pending Operations',
        mimeType: 'text/html;profile=mcp-app',
      })
    })

    it('returns the widget HTML on resources/read', async () => {
      const res = await handleMcpRequest(
        mcpRequest('resources/read', { uri: 'ui://pending-operations/app.html' })
      )
      const result = await parseResult(res)
      expect(result.contents).toHaveLength(1)
      expect(result.contents[0].mimeType).toBe('text/html;profile=mcp-app')
      expect(result.contents[0].text).toContain('Att godkänna')
    })

    it('projects the tool names inside the widget HTML for the accounted namespace', async () => {
      const res = await handleMcpRequest(
        mcpRequest('resources/read', { uri: 'ui://pending-operations/app.html' }, 'accounted')
      )
      const result = await parseResult(res)
      const html = result.contents[0].text as string
      expect(html).toContain('accounted_approve_pending_operation')
      expect(html).toContain('accounted_reject_pending_operation')
      expect(html).not.toContain('gnubok_approve_pending_operation')
    })
  })
})
