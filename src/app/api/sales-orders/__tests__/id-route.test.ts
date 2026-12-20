/**
 * GET/PATCH/DELETE /api/sales-orders/[id].
 *
 * Queue order for loadSalesOrder: sales_orders select, then the
 * sales_order_invoiced_quantities RPC.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
} from '@/tests/helpers'
import { IDS, invoicedRow, makeOrderCustomer, makeSalesOrder, makeSalesOrderItem } from '@/lib/sales-orders/__tests__/fixtures'
import type { SalesOrder } from '@/types'

const { supabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { GET, PATCH, DELETE } from '../[id]/route'

const params = createMockRouteParams({ id: IDS.order })
const url = `/api/sales-orders/${IDS.order}`

function unauthenticated() {
  requireAuthMock.mockResolvedValue({
    user: null,
    supabase,
    error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: IDS.user }, supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('GET /api/sales-orders/[id]', () => {
  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    const { status } = await parseJsonResponse(await GET(createMockRequest(url), params))
    expect(status).toBe(401)
  })

  it('returns 404 when the order is missing', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await GET(createMockRequest(url), params),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('SALES_ORDER_NOT_FOUND')
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('returns the order with sorted lines, derived quantities and a masked customer', async () => {
    enqueue({
      data: makeSalesOrder({
        customer: makeOrderCustomer({ customer_type: 'individual', personal_number: '199001011234' }),
        items: [
          makeSalesOrderItem({ id: IDS.item2, sort_order: 1, quantity: 5 }),
          makeSalesOrderItem({ id: IDS.item1, sort_order: 0, quantity: 10, delivered_qty: 3 }),
        ],
      }),
    })
    enqueue({ data: [invoicedRow(IDS.item1, '2')] })

    const { status, body } = await parseJsonResponse<{ data: SalesOrder }>(await GET(createMockRequest(url), params))

    expect(status).toBe(200)
    expect(body.data.id).toBe(IDS.order)
    expect(body.data.items?.map((i) => i.id)).toEqual([IDS.item1, IDS.item2])
    expect(body.data.items?.[0]).toMatchObject({ invoiced_qty: 2, remaining_qty: 8 })
    expect(body.data.items?.[1]).toMatchObject({ invoiced_qty: 0, remaining_qty: 5 })
    expect(body.data.delivery_progress).toBe('partial')
    expect(body.data.invoicing_progress).toBe('partial')
    // The embedded customer never carries the raw personnummer out.
    expect(body.data.customer?.personal_number).not.toBe('199001011234')
    expect(findCalls('sales_orders', 'eq')).toContainEqual(['id', IDS.order])
    expect(findCalls('sales_orders', 'eq')).toContainEqual(['company_id', IDS.company])
    // No source document to read.
    expect(body.data).toMatchObject({ source_document: null })
    expect(findCalls('invoices', 'eq')).toEqual([])
  })

  // The page asked GET /api/invoices/{id} for this, which the invoice route
  // never answered (405), so "Skapad från" said Proforma for every order,
  // offerter included. The order's GET carries it now.
  it('carries the offert or proforma the order was created from, read in the company', async () => {
    enqueue({ data: makeSalesOrder({ source_invoice_id: 'inv-quote-1' }) })
    enqueue({ data: [] })
    enqueue({ data: { document_type: 'quote', invoice_number: 'O-1042' } })

    const { status, body } = await parseJsonResponse<{ data: SalesOrder & { source_document: unknown } }>(
      await GET(createMockRequest(url), params),
    )

    expect(status).toBe(200)
    expect(body.data.source_document).toEqual({ document_type: 'quote', invoice_number: 'O-1042' })
    expect(findCalls('invoices', 'eq')).toEqual([
      ['id', 'inv-quote-1'],
      ['company_id', IDS.company],
    ])
  })

  it('still answers the order when the source document cannot be read, leaving the row out', async () => {
    enqueue({ data: makeSalesOrder({ source_invoice_id: 'inv-quote-1' }) })
    enqueue({ data: [] })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const { status, body } = await parseJsonResponse<{ data: SalesOrder & { source_document: unknown } }>(
      await GET(createMockRequest(url), params),
    )

    expect(status).toBe(200)
    expect(body.data.id).toBe(IDS.order)
    expect(body.data.source_document).toBeNull()
  })
})

describe('PATCH /api/sales-orders/[id]', () => {
  function patch(body: unknown) {
    return PATCH(createMockRequest(url, { method: 'PATCH', body }), params)
  }

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    const { status } = await parseJsonResponse(await patch({ notes: 'x' }))
    expect(status).toBe(401)
  })

  it('returns 400 for an empty items array', async () => {
    const { status } = await parseJsonResponse(await patch({ items: [] }))
    expect(status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('returns 400 for an unsupported currency', async () => {
    const { status } = await parseJsonResponse(await patch({ currency: 'JPY' }))
    expect(status).toBe(400)
  })

  it('returns 404 when the order is missing', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch({ notes: 'x' }))
    expect(status).toBe(404)
    expect(body.error.code).toBe('SALES_ORDER_NOT_FOUND')
  })

  it('returns 409 SALES_ORDER_NOT_EDITABLE for a completed order', async () => {
    enqueue({ data: makeSalesOrder({ status: 'completed' }) })
    enqueue({ data: [] })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch({ notes: 'x' }))
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_NOT_EDITABLE')
  })

  it('returns 409 SALES_ORDER_LINE_LOCKED when an invoiced line is dropped', async () => {
    enqueue({ data: makeSalesOrder({ status: 'confirmed', items: [makeSalesOrderItem({ id: IDS.item1 })] }) })
    enqueue({ data: [invoicedRow(IDS.item1, 2)] })
    enqueue({ data: makeOrderCustomer() })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(
      await patch({ items: [{ description: 'Ny rad', quantity: 1, unit: 'st', unit_price: 10, vat_rate: 25 }] }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_LINE_LOCKED')
    expect(body.error.details).toMatchObject({ sales_order_item_id: IDS.item1 })
  })

  it('returns 409 and saves nothing when goods sold abroad get another customer without a destination', async () => {
    enqueue({
      data: makeSalesOrder({
        status: 'confirmed',
        vat_statement: { vat_treatment: 'export', delivery_country: 'US' },
        items: [makeSalesOrderItem({ vat_rate: 0 })],
      }),
    })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null, count: 0 })
    enqueue({ data: makeOrderCustomer({ id: IDS.otherCustomer, customer_type: 'non_eu_business', country: 'NO' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await patch({ customer_id: IDS.otherCustomer }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_GOODS_DESTINATION_REQUIRED')
    expect(findCall('sales_orders', 'update')).toBeUndefined()
  })

  it('returns 400 for a delivery country no country has', async () => {
    const { status } = await parseJsonResponse(await patch({ delivery_country: 'ZZ' }))
    expect(status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('updates the header and answers with the reloaded order', async () => {
    enqueue({ data: makeSalesOrder({ status: 'draft' }) })
    enqueue({ data: [] })
    enqueue({ data: makeOrderCustomer() })
    enqueue({ data: null }) // header update
    enqueue({ data: makeSalesOrder({ status: 'draft', notes: 'Ring innan leverans' }) })
    enqueue({ data: [] })

    const { status, body } = await parseJsonResponse<{ data: SalesOrder }>(
      await patch({ notes: 'Ring innan leverans', invoice_marking: 'PO-4711' }),
    )

    expect(status).toBe(200)
    expect(body.data.notes).toBe('Ring innan leverans')
    expect(body.data.delivery_progress).toBe('none')
    expect(findCall('sales_orders', 'update')![0]).toMatchObject({ notes: 'Ring innan leverans', invoice_marking: 'PO-4711' })
  })
})

describe('DELETE /api/sales-orders/[id]', () => {
  function del() {
    return DELETE(createMockRequest(url, { method: 'DELETE' }), params)
  }

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    const { status } = await parseJsonResponse(await del())
    expect(status).toBe(401)
  })

  it('returns 404 when the order is missing', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await del())
    expect(status).toBe(404)
    expect(body.error.code).toBe('SALES_ORDER_NOT_FOUND')
    expect(findCall('sales_orders', 'delete')).toBeUndefined()
  })

  it('returns 409 for a confirmed order', async () => {
    enqueue({ data: makeSalesOrder({ status: 'confirmed' }) })
    enqueue({ data: [] })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(
      await del(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_INVALID_STATE')
    expect(body.error.details).toMatchObject({ status: 'confirmed', action: 'delete' })
    expect(findCall('sales_orders', 'delete')).toBeUndefined()
  })

  it('returns 409 SALES_ORDER_HAS_INVOICES when an invoice is linked', async () => {
    enqueue({ data: makeSalesOrder({ status: 'cancelled' }) })
    enqueue({ data: [] })
    enqueue({ data: [] }) // hasOpenInvoices rpc
    enqueue({ data: null, count: 1 }) // header-linked invoice
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await del())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_HAS_INVOICES')
    expect(findCall('sales_orders', 'delete')).toBeUndefined()
  })

  it('maps the RESTRICT FK on delete onto 409 SALES_ORDER_HAS_INVOICES (makulerad invoice still linked)', async () => {
    // A cancelled invoice carries 0 invoiced quantity and is excluded from
    // the header count, so the pre-checks let the delete through and the FK
    // is the authority.
    enqueue({ data: makeSalesOrder({ status: 'cancelled' }) })
    enqueue({ data: [] })
    enqueue({ data: [] }) // hasOpenInvoices rpc
    enqueue({ data: null, count: 0 }) // no non-cancelled invoice
    enqueue({
      data: null,
      error: {
        code: '23503',
        message:
          'update or delete on table "sales_orders" violates foreign key constraint "invoices_sales_order_id_fkey" on table "invoices"',
      },
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await del())

    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_HAS_INVOICES')
    expect(findCall('sales_orders', 'delete')).toBeDefined()
  })

  it('maps the line-level RESTRICT FK on delete onto 409 SALES_ORDER_LINE_LOCKED', async () => {
    enqueue({ data: makeSalesOrder({ status: 'draft' }) })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null, count: 0 })
    enqueue({
      data: null,
      error: {
        code: '23503',
        message:
          'update or delete on table "sales_order_items" violates foreign key constraint "invoice_items_sales_order_item_id_fkey" on table "invoice_items"',
      },
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await del())

    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_LINE_LOCKED')
  })

  it('hard-deletes a draft with no invoices', async () => {
    enqueue({ data: makeSalesOrder({ status: 'draft' }) })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null, count: 0 })
    enqueue({ data: [{ id: IDS.order }] }) // delete (status-guarded, one row matched)

    const { status, body } = await parseJsonResponse<{ data: { id: string; deleted: boolean } }>(await del())

    expect(status).toBe(200)
    expect(body.data).toEqual({ id: IDS.order, deleted: true })
    expect(findCall('sales_orders', 'delete')).toBeDefined()
    const eqs = findCalls('sales_orders', 'eq')
    expect(eqs).toContainEqual(['id', IDS.order])
    expect(eqs).toContainEqual(['company_id', IDS.company])
    // Status in the delete predicate: a concurrent confirm must not be deleted.
    expect(findCall('sales_orders', 'in')).toEqual(['status', ['draft', 'cancelled']])
    // The first sales_orders select is loadSalesOrder's projection; the delete chain's is ['id'].
    expect(findCalls('sales_orders', 'select')).toContainEqual(['id'])
  })

  it('returns 409 SALES_ORDER_INVALID_STATE when the delete matches zero rows (confirmed concurrently)', async () => {
    enqueue({ data: makeSalesOrder({ status: 'draft' }) })
    enqueue({ data: [] })
    enqueue({ data: [] }) // hasOpenInvoices rpc
    enqueue({ data: null, count: 0 }) // no linked invoice
    enqueue({ data: [] }) // delete: the status predicate no longer matches

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(
      await del(),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_INVALID_STATE')
    expect(body.error.details).toMatchObject({ action: 'delete', reason: 'status changed concurrently' })
    expect(findCall('sales_orders', 'delete')).toBeDefined()
  })

  it('treats a null delete result as the same conflict', async () => {
    enqueue({ data: makeSalesOrder({ status: 'cancelled' }) })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null, count: 0 })
    enqueue({ data: null }) // delete

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await del())

    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_INVALID_STATE')
  })
})
