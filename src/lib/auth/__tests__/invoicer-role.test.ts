import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  INVOICER_API_OPERATION_ROUTES,
  INVOICER_API_SCOPES,
  INVOICER_HOME,
  INVOICER_PAGES,
  INVOICER_ROUTE_REFUSAL,
  INVOICER_ROUTES,
  invoicerRouteAccess,
  isAttestRole,
  isBookkeepingWriterRole,
  invoicerPageRedirect,
  isInvoicerPagePath,
  INVOICER_API_INPUT_ROUTES,
  INVOICER_MCP_PREVIEW_ROUTES,
  INVOICER_MCP_TOOL_ROUTES,
  roleAllowsApiInput,
  roleAllowsApiOperation,
  roleAllowsMcpTool,
  roleAllowsScope,
  roleMayIssueInvoicePaid,
  roleReachesRoute,
  roleReadsMcpResources,
} from '../invoicer-role'

const ID = '7f3c2a10-1b2c-4d5e-8f90-123456789abc'
const ROOT = process.cwd()

describe('the invoicer allowlist', () => {
  // The guard: a route or page joins the role's reach only by editing this
  // test, so every widening is a reviewed line in a diff. A `scoped` route
  // runs on a service-role client: add one only for a write the invoicing
  // pages need, never for a read.
  it('is exactly this list of routes', () => {
    expect(INVOICER_ROUTES).toEqual({
      'GET /api/invoices': 'session',
      'POST /api/invoices': 'scoped',
      'PATCH /api/invoices/[id]': 'scoped',
      'DELETE /api/invoices/[id]': 'scoped',
      'POST /api/invoices/[id]/send': 'scoped',
      // The list's Bokför och skicka reads how each ticked draft would go.
      'GET /api/invoices/send-plan': 'session',
      // for #206: number a draft the role saved, issue it without sending,
      // read its delivery history and the PDF a delivery archived.
      'POST /api/invoices/[id]/finalize': 'scoped',
      'POST /api/invoices/[id]/mark-sent': 'scoped',
      'GET /api/invoices/[id]/deliveries': 'session',
      'GET /api/invoices/[id]/archived-pdf': 'scoped',
      'POST /api/invoices/[id]/convert': 'scoped',
      'POST /api/invoices/[id]/convert-to-order': 'scoped',
      'POST /api/invoices/[id]/quote-status': 'scoped',
      'GET /api/invoices/[id]/pdf': 'scoped',
      'POST /api/invoices/preview-pdf': 'scoped',
      'POST /api/invoices/preview-email': 'scoped',
      'GET /api/invoices/[id]/preview-email': 'scoped',
      'GET /api/invoices/next-number': 'scoped',
      'GET /api/customers': 'session',
      'POST /api/customers': 'scoped',
      'GET /api/customers/[id]': 'session',
      'PATCH /api/customers/[id]': 'scoped',
      'DELETE /api/customers/[id]': 'scoped',
      'POST /api/customers/[id]/archive': 'scoped',
      'DELETE /api/customers/[id]/archive': 'scoped',
      'GET /api/articles': 'session',
      'POST /api/articles': 'scoped',
      'GET /api/articles/[id]': 'session',
      'PATCH /api/articles/[id]': 'scoped',
      'DELETE /api/articles/[id]': 'scoped',
      'GET /api/sales-orders': 'session',
      'POST /api/sales-orders': 'scoped',
      'GET /api/sales-orders/[id]': 'session',
      'PATCH /api/sales-orders/[id]': 'scoped',
      'DELETE /api/sales-orders/[id]': 'scoped',
      'POST /api/sales-orders/[id]/transition': 'scoped',
      'POST /api/sales-orders/[id]/create-invoice': 'scoped',
      'GET /api/settings': 'session',
      'POST /api/vat/validate': 'session',
      'GET /api/vat/registrations': 'session',
      'GET /api/invoice-designs': 'session',
      'POST /api/customers/peppol-lookup': 'session',
      'GET /api/currency/rate': 'session',
    })
  })

  it('is exactly this list of pages and scopes', () => {
    expect(INVOICER_HOME).toBe('/invoices')
    expect(INVOICER_PAGES).toEqual([
      '/invoices',
      '/invoices/new',
      '/invoices/[id]',
      '/invoices/[id]/edit',
      '/quotes',
      '/customers',
      '/customers/[id]',
      '/articles',
      '/articles/[id]',
      '/sales-orders',
      '/sales-orders/new',
      '/sales-orders/[id]',
      '/sales-orders/[id]/edit',
      '/settings/account',
    ])
    expect([...INVOICER_API_SCOPES].sort()).toEqual([
      'articles:read',
      'articles:write',
      'customers:read',
      'customers:write',
      // Narrower than invoices:write, which the role already holds (crm#1548).
      'invoices:draft',
      'invoices:read',
      'invoices:write',
    ])
  })

  it('names only routes that exist, export the method and go through withRouteContext', () => {
    for (const key of Object.keys(INVOICER_ROUTES)) {
      const [method, path] = key.split(' ')
      const file = join(ROOT, 'src/app', path, 'route.ts')
      expect(existsSync(file), key).toBe(true)
      const source = readFileSync(file, 'utf8')
      expect(source, key).toMatch(new RegExp(`export const ${method}\\b`))
      expect(source, key).toContain('withRouteContext')
    }
  })

  it('lets no scoped route open its own service-role client', () => {
    for (const [key, access] of Object.entries(INVOICER_ROUTES)) {
      if (access !== 'scoped') continue
      const source = readFileSync(join(ROOT, 'src/app', key.split(' ')[1], 'route.ts'), 'utf8')
      expect(source, key).not.toMatch(/createServiceClient(NoCookies)?\(/)
    }
  })

  it('stays out of the books', () => {
    // Of vat/: the check of a buyer's number, and the list of numbers from
    // other countries an invoice can be made under. Nothing under that list.
    const forbidden =
      /^\/api\/(salary|payslip|agi|bookkeeping|transactions|bank|reports|documents|arkiv|export|import|events|webhooks|v1|agent|supplier-invoices|payments|reconciliation|skatteverket|vat\/(?!validate|registrations$))/
    for (const key of Object.keys(INVOICER_ROUTES)) {
      expect(key.split(' ')[1], key).not.toMatch(forbidden)
    }
    for (const page of INVOICER_PAGES) {
      expect(page, page).not.toMatch(/^\/(salary|bookkeeping|transactions|reports|arkiv|payments|supplier-invoices|kpi|chat)/)
    }
  })

  it('names only pages that exist', () => {
    for (const page of INVOICER_PAGES) {
      const file = join(ROOT, 'src/app/(dashboard)', page, 'page.tsx')
      expect(existsSync(file), page).toBe(true)
    }
  })
})

describe('invoicerRouteAccess', () => {
  it('matches method and path, with a uuid for [id]', () => {
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/send`)).toBe('scoped')
    expect(invoicerRouteAccess('post', `/api/invoices/${ID}/send`)).toBe('scoped')
    expect(invoicerRouteAccess('GET', '/api/invoices')).toBe('session')
    expect(invoicerRouteAccess('GET', `/api/customers/${ID}`)).toBe('session')
    expect(invoicerRouteAccess('GET', '/api/invoices/next-number')).toBe('scoped')
  })

  it('reaches its own invoice from draft to sent: number, issue, delivery history, archived PDF (for #206)', () => {
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/finalize`)).toBe('scoped')
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/mark-sent`)).toBe('scoped')
    expect(invoicerRouteAccess('GET', `/api/invoices/${ID}/deliveries`)).toBe('session')
    expect(invoicerRouteAccess('GET', `/api/invoices/${ID}/archived-pdf`)).toBe('scoped')
    // Only as named: no other method, no path under them.
    expect(invoicerRouteAccess('GET', `/api/invoices/${ID}/finalize`)).toBeNull()
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/deliveries`)).toBeNull()
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/archived-pdf`)).toBeNull()
    expect(invoicerRouteAccess('GET', `/api/invoices/${ID}/deliveries/${ID}`)).toBeNull()
  })

  it('still stops at the payment, the books and the document archive around the invoice', () => {
    for (const [method, path] of [
      ['POST', `/api/invoices/${ID}/mark-paid`],
      ['POST', `/api/invoices/${ID}/book`],
      ['POST', `/api/invoices/${ID}/cancel`],
      ['POST', `/api/invoices/${ID}/resend`],
      ['POST', `/api/invoices/${ID}/send-payment-confirmation`],
      ['POST', `/api/invoices/${ID}/refresh-exchange-rate`],
      ['GET', `/api/invoices/${ID}/attachments`],
      ['POST', `/api/invoices/${ID}/attachments`],
      ['GET', `/api/invoices/${ID}/underlag`],
      ['POST', `/api/invoices/${ID}/underlag`],
      ['GET', `/api/invoices/${ID}/rot-rut`],
      ['GET', `/api/invoices/${ID}/peppol`],
      ['POST', `/api/invoices/${ID}/peppol/send`],
      ['GET', `/api/invoices/${ID}/peppol/deliveries`],
      ['GET', `/api/invoices/${ID}/digital-mailbox`],
      ['POST', `/api/invoices/${ID}/digital-mailbox/send`],
      ['GET', `/api/invoices/${ID}/collection`],
      ['GET', `/api/invoices/${ID}/customer-loss`],
      ['GET', `/api/documents/${ID}/inline`],
      ['GET', '/api/documents'],
      ['GET', '/api/bookkeeping/accounts'],
      ['GET', '/api/import/sie/holds'],
      ['GET', '/api/reminders/overview'],
      ['GET', '/api/cash-accounts/payee-defaults'],
    ]) {
      expect(invoicerRouteAccess(method, path), `${method} ${path}`).toBeNull()
    }
  })

  it('refuses everything else', () => {
    expect(invoicerRouteAccess('GET', `/api/salary/runs/${ID}/underlag/pdf`)).toBeNull()
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/mark-paid`)).toBeNull()
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/link-to-voucher`)).toBeNull()
    expect(invoicerRouteAccess('GET', `/api/invoices/${ID}/voucher-candidates`)).toBeNull()
    expect(invoicerRouteAccess('GET', '/api/events')).toBeNull()
    expect(invoicerRouteAccess('GET', '/api/transactions')).toBeNull()
    expect(invoicerRouteAccess('PUT', '/api/settings')).toBeNull()
    expect(invoicerRouteAccess('DELETE', '/api/invoices/autogiro')).toBeNull()
    expect(invoicerRouteAccess('PATCH', '/api/invoices/not-a-uuid')).toBeNull()
    expect(invoicerRouteAccess('POST', `/api/invoices/${ID}/send/extra`)).toBeNull()
  })
})

describe('isInvoicerPagePath', () => {
  it('opens the invoicing pages and nothing else', () => {
    expect(isInvoicerPagePath('/invoices')).toBe(true)
    expect(isInvoicerPagePath(`/invoices/${ID}`)).toBe(true)
    expect(isInvoicerPagePath(`/invoices/${ID}/edit`)).toBe(true)
    expect(isInvoicerPagePath('/quotes')).toBe(true)
    expect(isInvoicerPagePath('/settings/account')).toBe(true)
    expect(isInvoicerPagePath('/')).toBe(false)
    expect(isInvoicerPagePath('/invoices/autogiro')).toBe(false)
    expect(isInvoicerPagePath('/invoices/settlements')).toBe(false)
    expect(isInvoicerPagePath('/salary')).toBe(false)
    expect(isInvoicerPagePath('/bookkeeping')).toBe(false)
    expect(isInvoicerPagePath('/settings/members')).toBe(false)
  })
})

describe('invoicerPageRedirect', () => {
  it('sends an invoicer from any other page to the invoices', () => {
    expect(invoicerPageRedirect('invoicer', '/')).toBe(INVOICER_HOME)
    expect(invoicerPageRedirect('invoicer', '/inkorg')).toBe(INVOICER_HOME)
    expect(invoicerPageRedirect('invoicer', '/settings/anpassa')).toBe(INVOICER_HOME)
    expect(invoicerPageRedirect('invoicer', '/invoices/autogiro')).toBe(INVOICER_HOME)
    // A lost pathname sends the role home, never further in.
    expect(invoicerPageRedirect('invoicer', '')).toBe(INVOICER_HOME)
  })

  it('lets an invoicer stay on the invoicing pages, so the redirect cannot loop', () => {
    expect(invoicerPageRedirect('invoicer', INVOICER_HOME)).toBeNull()
    expect(invoicerPageRedirect('invoicer', `/invoices/${ID}/edit`)).toBeNull()
    expect(invoicerPageRedirect('invoicer', '/customers')).toBeNull()
    expect(invoicerPageRedirect('invoicer', '/settings/account')).toBeNull()
  })

  it('never moves any other role', () => {
    for (const role of ['owner', 'admin', 'member', 'viewer', '', null, undefined]) {
      expect(invoicerPageRedirect(role, '/')).toBeNull()
      expect(invoicerPageRedirect(role, '/salary')).toBeNull()
    }
  })
})

describe('roleAllowsScope', () => {
  it('leaves every other role to its key scopes', () => {
    for (const role of ['owner', 'admin', 'member', 'viewer', undefined, null]) {
      expect(roleAllowsScope(role, 'payroll:read')).toBe(true)
      expect(roleAllowsScope(role, undefined)).toBe(true)
      expect(roleAllowsScope(role, 'authenticated')).toBe(true)
    }
  })

  it('limits the invoicer to customers, invoices and articles', () => {
    expect(roleAllowsScope('invoicer', 'invoices:write')).toBe(true)
    expect(roleAllowsScope('invoicer', 'customers:read')).toBe(true)
    expect(roleAllowsScope('invoicer', 'articles:write')).toBe(true)
    expect(roleAllowsScope('invoicer', 'payroll:read')).toBe(false)
    expect(roleAllowsScope('invoicer', 'reports:read')).toBe(false)
    expect(roleAllowsScope('invoicer', 'transactions:read')).toBe(false)
    expect(roleAllowsScope('invoicer', 'documents:read')).toBe(false)
    expect(roleAllowsScope('invoicer', 'events:read')).toBe(false)
    expect(roleAllowsScope('invoicer', 'webhooks:manage')).toBe(false)
    expect(roleAllowsScope('invoicer', 'authenticated')).toBe(false)
    expect(roleAllowsScope('invoicer', undefined)).toBe(false)
  })
})

describe('isBookkeepingWriterRole', () => {
  it('is owner, admin and member', () => {
    expect(['owner', 'admin', 'member', 'viewer', 'invoicer'].filter(isBookkeepingWriterRole)).toEqual([
      'owner',
      'admin',
      'member',
    ])
  })
})

describe('isAttestRole', () => {
  it('is those who keep the books and viewer, never invoicer (crm#1569)', () => {
    expect(['owner', 'admin', 'member', 'viewer', 'invoicer', null, undefined].filter(isAttestRole)).toEqual(['owner', 'admin', 'member', 'viewer'])
  })
})

describe('roleMayIssueInvoicePaid', () => {
  it('refuses the invoicer only: issuing paid also registers the payment', () => {
    expect(['owner', 'admin', 'member', 'viewer', 'invoicer', null, undefined].filter(roleMayIssueInvoicePaid)).toEqual([
      'owner',
      'admin',
      'member',
      'viewer',
      null,
      undefined,
    ])
  })

  it('leaves the approval of one staged over MCP outside the role', () => {
    expect(INVOICER_API_SCOPES.some((scope) => scope.startsWith('pending_operations:'))).toBe(false)
    expect(Object.keys(INVOICER_ROUTES).some((route) => route.includes('pending-operations'))).toBe(false)
  })
})

describe('the doors the role is refused inside its scopes', () => {
  // The guard, as for INVOICER_ROUTES: a door leaves or joins these lists
  // only by editing this test.
  it('is exactly these v1 operations, each with the dashboard route that does the same', () => {
    expect(INVOICER_API_OPERATION_ROUTES).toEqual({
      'invoices.mark-paid': 'POST /api/invoices/[id]/mark-paid',
      'invoices.book': 'POST /api/invoices/[id]/book',
      'invoices.bulk-book': 'POST /api/invoices/bulk-book',
      'invoices.underlag.list': 'GET /api/invoices/[id]/underlag',
      'invoices.underlag.attach': 'POST /api/invoices/[id]/underlag',
      'invoices.underlag.detach': 'DELETE /api/invoices/[id]/underlag/[documentId]',
      'invoices.attachments.list': 'GET /api/invoices/[id]/attachments',
      'invoices.attachments.attach': 'POST /api/invoices/[id]/attachments',
      'invoices.attachments.detach': 'DELETE /api/invoices/[id]/attachments/[documentId]',
      'invoices.cancel': 'POST /api/invoices/[id]/cancel',
      'invoices.peppol-readiness': 'GET /api/invoices/[id]/peppol',
      'invoices.peppol-deliveries': 'GET /api/invoices/[id]/peppol/deliveries',
      'invoices.send-peppol': 'POST /api/invoices/[id]/peppol/send',
      'invoices.send-digital-mailbox': 'POST /api/invoices/[id]/digital-mailbox/send',
      'invoices.late-payment-interest.get': 'GET /api/invoices/late-payment-interest',
      'recurring-invoice-schedules.list': 'GET /api/invoices/recurring',
      'recurring-invoice-schedules.create': 'POST /api/invoices/recurring',
      'recurring-invoice-schedules.update': 'PATCH /api/invoices/recurring/[id]',
      'customers.merge': 'POST /api/customers/merge',
      'customers.merge.undo': 'POST /api/customers/merge/undo',
      'collections.candidates.list': 'GET /api/collections/candidates',
      'collections.cases.get': 'GET /api/invoices/[id]/collection',
      'collections.cases.open': 'POST /api/invoices/[id]/collection',
      'collections.cases.action': 'POST /api/invoices/[id]/collection/actions',
      'collections.settlements.list': 'GET /api/collections/settlements',
      'collections.payments.book': 'POST /api/collections/payments/[id]/book',
      'invoices.setoff.book': 'POST /api/parties/[id]/setoffs',
      'invoices.send-payment-confirmation': 'POST /api/invoices/[id]/send-payment-confirmation',
      'webshop-orders.create-invoice': 'POST /api/webshop-orders/[id]/create-invoice',
    })
  })

  it('is exactly these inputs and MCP tools', () => {
    expect(INVOICER_API_INPUT_ROUTES).toEqual({
      'invoices.create': { input: 'is_self_billed', route: 'POST /api/invoices/self-billed' },
      'invoices.link-credit-note': { input: 'journal_entry_id', route: 'POST /api/invoices/[id]/link-to-voucher' },
      'invoices.send': { input: 'attachment_document_ids', route: 'POST /api/invoices/[id]/attachments' },
    })
    expect(INVOICER_MCP_TOOL_ROUTES).toEqual({
      gnubok_get_party: 'GET /api/parties/[id]',
      gnubok_find_voucher_candidates_for_invoice: 'GET /api/invoices/[id]/voucher-candidates',
      gnubok_list_rot_rut_payout_requests: 'GET /api/rot-rut/payout-requests',
      gnubok_generate_rot_rut_file: 'POST /api/rot-rut/payout-file',
      gnubok_import_rot_rut_beslut: 'POST /api/rot-rut/beslut/import',
    })
    expect(INVOICER_MCP_PREVIEW_ROUTES).toEqual({
      gnubok_link_invoice_to_voucher: 'POST /api/invoices/[id]/link-to-voucher',
      gnubok_register_booked_invoice: 'POST /api/invoices/[id]/registration-voucher',
      gnubok_attach_invoice_underlag: 'POST /api/invoices/[id]/underlag',
      gnubok_detach_invoice_underlag: 'DELETE /api/invoices/[id]/underlag/[documentId]',
    })
  })

  it('names dashboard routes that exist, go through withRouteContext and refuse the role', () => {
    const routes = [
      ...Object.values(INVOICER_API_OPERATION_ROUTES),
      ...Object.values(INVOICER_API_INPUT_ROUTES).map((rule) => rule.route),
      ...Object.values(INVOICER_MCP_TOOL_ROUTES),
      ...Object.values(INVOICER_MCP_PREVIEW_ROUTES),
    ]
    for (const route of routes) {
      const [method, path] = route.split(' ')
      const file = join(ROOT, 'src/app', path, 'route.ts')
      expect(existsSync(file), route).toBe(true)
      const source = readFileSync(file, 'utf8')
      expect(source, route).toMatch(new RegExp(`export const ${method}\\b`))
      expect(source, route).toContain('withRouteContext')
      expect(invoicerRouteAccess(method, path.replaceAll(/\[\w+\]/g, ID)), route).toBeNull()
    }
  })
})

describe('roleReachesRoute', () => {
  it('answers for the invoicer as the allowlist does, and lets every other role through', () => {
    expect(roleReachesRoute('invoicer', 'POST /api/invoices/[id]/send')).toBe(true)
    expect(roleReachesRoute('invoicer', 'GET /api/customers/[id]')).toBe(true)
    expect(roleReachesRoute('invoicer', 'POST /api/invoices/self-billed')).toBe(false)
    expect(roleReachesRoute('invoicer', 'POST /api/invoices/[id]/mark-paid')).toBe(false)
    expect(roleReachesRoute('invoicer', 'DELETE /api/invoices/[id]/underlag/[documentId]')).toBe(false)
    for (const role of ['owner', 'admin', 'member', 'viewer', null, undefined]) {
      expect(roleReachesRoute(role, 'POST /api/invoices/self-billed'), String(role)).toBe(true)
    }
  })
})

describe('roleAllowsApiOperation', () => {
  it('refuses the invoicer each operation whose dashboard route it is refused, and no other role', () => {
    for (const operation of Object.keys(INVOICER_API_OPERATION_ROUTES)) {
      expect(roleAllowsApiOperation('invoicer', operation), operation).toBe(false)
      for (const role of ['owner', 'admin', 'member', 'viewer', null, undefined]) {
        expect(roleAllowsApiOperation(role, operation), `${role} ${operation}`).toBe(true)
      }
    }
  })

  it('leaves the invoicer every other operation, which its scopes decide', () => {
    for (const operation of ['invoices.create', 'invoices.mark-sent', 'invoices.send', 'invoices.credit', 'customers.create', 'constructor']) {
      expect(roleAllowsApiOperation('invoicer', operation), operation).toBe(true)
    }
  })

  it('answers as the dashboard answers the role outside its routes', () => {
    expect(INVOICER_ROUTE_REFUSAL).toEqual({
      code: 'INVOICER_ROUTE_NOT_ALLOWED',
      messageSv: 'Rollen Fakturering når bara kunder, fakturor, offerter, order och artiklar.',
      messageEn: 'The Invoicing role reaches only customers, invoices, quotes, orders and articles.',
    })
  })
})

describe('roleAllowsApiInput', () => {
  const JE = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d'

  it('refuses the invoicer a call that carries one of the inputs, and no other role', () => {
    expect(roleAllowsApiInput('invoicer', 'invoices.create', { is_self_billed: true })).toBe(false)
    expect(roleAllowsApiInput('invoicer', 'invoices.link-credit-note', { credit_note_id: ID, journal_entry_id: JE })).toBe(false)
    expect(roleAllowsApiInput('invoicer', 'invoices.send', { attachment_document_ids: [ID] })).toBe(false)
    for (const role of ['owner', 'admin', 'member', 'viewer', null, undefined]) {
      expect(roleAllowsApiInput(role, 'invoices.link-credit-note', { journal_entry_id: JE }), String(role)).toBe(true)
    }
  })

  it('leaves the invoicer the same operation without the input', () => {
    expect(roleAllowsApiInput('invoicer', 'invoices.create', {})).toBe(true)
    expect(roleAllowsApiInput('invoicer', 'invoices.create', { is_self_billed: false })).toBe(true)
    expect(roleAllowsApiInput('invoicer', 'invoices.link-credit-note', { credit_note_id: ID })).toBe(true)
    expect(roleAllowsApiInput('invoicer', 'invoices.link-credit-note', { journal_entry_id: null })).toBe(true)
    expect(roleAllowsApiInput('invoicer', 'invoices.update', { is_self_billed: true })).toBe(true)
    // An empty list attaches nothing.
    expect(roleAllowsApiInput('invoicer', 'invoices.send', { attachment_document_ids: [] })).toBe(true)
    expect(roleAllowsApiInput('invoicer', 'invoices.send', { additional_bcc: ['x@example.com'] })).toBe(true)
  })
})

describe('roleReadsMcpResources', () => {
  it('keeps the invoicer out of the data resources, and no other role', () => {
    expect(['owner', 'admin', 'member', 'viewer', 'invoicer', null, undefined].filter(roleReadsMcpResources)).toEqual([
      'owner',
      'admin',
      'member',
      'viewer',
      null,
      undefined,
    ])
  })
})

describe('roleAllowsMcpTool', () => {
  it('refuses the invoicer a tool that runs on the call where its route is outside the role', () => {
    for (const name of Object.keys(INVOICER_MCP_TOOL_ROUTES)) {
      expect(roleAllowsMcpTool('invoicer', { name, stages: false }), name).toBe(false)
      expect(roleAllowsMcpTool('owner', { name, stages: false }), name).toBe(true)
    }
    // A generated tool is its operation's.
    expect(roleAllowsMcpTool('invoicer', { name: 'gnubok_list_invoice_underlag', operation: 'invoices.underlag.list', stages: false })).toBe(false)
    expect(roleAllowsMcpTool('member', { name: 'gnubok_list_invoice_underlag', operation: 'invoices.underlag.list', stages: false })).toBe(true)
  })

  it('refuses the invoicer a staging tool whose preview shows a verifikat or an archived file, and no other role', () => {
    const preview = [
      { name: 'gnubok_link_invoice_to_voucher', stages: true },
      { name: 'gnubok_register_booked_invoice', stages: true },
      { name: 'gnubok_attach_invoice_underlag', operation: 'invoices.underlag.attach', stages: true },
      { name: 'gnubok_detach_invoice_underlag', operation: 'invoices.underlag.detach', stages: true },
    ]
    expect(preview.map((tool) => tool.name).sort()).toEqual(Object.keys(INVOICER_MCP_PREVIEW_ROUTES).sort())
    for (const tool of preview) {
      expect(roleAllowsMcpTool('invoicer', tool), tool.name).toBe(false)
      for (const role of ['owner', 'admin', 'member', 'viewer', null, undefined]) {
        expect(roleAllowsMcpTool(role, tool), `${role} ${tool.name}`).toBe(true)
      }
    }
  })

  it('leaves the invoicer a tool that stages, and one inside its routes', () => {
    expect(roleAllowsMcpTool('invoicer', { name: 'gnubok_book_invoice', operation: 'invoices.book', stages: true })).toBe(true)
    expect(roleAllowsMcpTool('invoicer', { name: 'gnubok_mark_invoice_as_paid', stages: true })).toBe(true)
    expect(roleAllowsMcpTool('invoicer', { name: 'gnubok_get_invoice', stages: false })).toBe(true)
    expect(roleAllowsMcpTool('invoicer', { name: 'gnubok_set_quote_status', stages: false })).toBe(true)
  })
})
