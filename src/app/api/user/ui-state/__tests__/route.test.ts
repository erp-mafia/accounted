/**
 * Tests for POST /api/user/ui-state: the per-user UI preference bag
 * (split-button create modes, assistant panel geometry, column visibility).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

import { POST } from '../route'

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
})

function request(body: unknown) {
  return createMockRequest('/api/user/ui-state', { method: 'POST', body })
}

describe('POST /api/user/ui-state', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const res = await POST(request({ create_mode: { bookkeeping: 'mall' } }))
    expect(res.status).toBe(401)
  })

  it('returns 400 on unknown keys (strict schema)', async () => {
    const res = await POST(request({ create_mode: { bookkeeping: 'mall' }, evil: 'x' }))
    expect(res.status).toBe(400)
  })

  it('returns 400 on wrong value types', async () => {
    const res = await POST(request({ create_mode: { bookkeeping: 42 } }))
    expect(res.status).toBe(400)
  })

  it('returns 400 on unknown agent_panel keys (strict schema)', async () => {
    const res = await POST(request({ agent_panel: { mode: 'docked', evil: 1 } }))
    expect(res.status).toBe(400)
  })

  it('returns 400 on an invalid agent_panel mode', async () => {
    const res = await POST(request({ agent_panel: { mode: 'popup' } }))
    expect(res.status).toBe(400)
  })

  it('returns 400 on fractional float pixels', async () => {
    const res = await POST(
      request({ agent_panel: { float: { x: 10.5, y: 0, w: 400, h: 500 } } }),
    )
    expect(res.status).toBe(400)
  })

  it('returns 400 on an incomplete float rect', async () => {
    const res = await POST(request({ agent_panel: { float: { x: 10, y: 0, w: 400 } } }))
    expect(res.status).toBe(400)
  })

  it('merges agent_panel keys instead of replacing the object', async () => {
    enqueue({
      data: {
        ui_state: {
          agent_panel: { mode: 'docked', dock_width: 620 },
        },
      },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { agent_panel: Record<string, unknown> } }
    }>(await POST(request({ agent_panel: { mode: 'floating' } })))

    expect(status).toBe(200)
    // dock_width survives a mode-only patch: undocking must not forget the
    // user's chosen docked width.
    expect(body.data.ui_state.agent_panel).toEqual({ mode: 'floating', dock_width: 620 })
  })

  it('accepts a full agent_panel geometry payload', async () => {
    enqueue({ data: null })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { agent_panel: Record<string, unknown> } }
    }>(
      await POST(
        request({
          agent_panel: {
            mode: 'floating',
            dock_width: 480,
            float: { x: 1200, y: 300, w: 420, h: 640 },
          },
        }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.agent_panel).toEqual({
      mode: 'floating',
      dock_width: 480,
      float: { x: 1200, y: 300, w: 420, h: 640 },
    })
  })

  it('merges the patch into the existing ui_state', async () => {
    // select existing row
    enqueue({
      data: { ui_state: { create_mode: { bookkeeping: 'mall' }, tx_columns: { hidden: ['date'] } } },
    })
    // upsert result
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { create_mode: Record<string, string>; tx_columns: { hidden: string[] } } }
    }>(await POST(request({ create_mode: { invoices: 'offert' } })))

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({
      create_mode: { bookkeeping: 'mall', invoices: 'offert' },
      tx_columns: { hidden: ['date'] },
    })
  })

  it('handles a missing preferences row (first write)', async () => {
    enqueue({ data: null }) // no existing row
    enqueue({ data: null }) // upsert

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { tx_columns: { hidden: string[] } } }
    }>(await POST(request({ tx_columns: { hidden: ['account'] } })))

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({ tx_columns: { hidden: ['account'] } })
  })

  it('returns 400 when a trial_expired_ack key is not a company UUID', async () => {
    const res = await POST(request({ trial_expired_ack: { 'not-a-uuid': new Date().toISOString() } }))
    expect(res.status).toBe(400)
  })

  it('returns 400 when a trial_expired_ack value is not an ISO timestamp', async () => {
    const res = await POST(
      request({ trial_expired_ack: { '11111111-1111-4111-8111-111111111111': 'yesterday' } }),
    )
    expect(res.status).toBe(400)
  })

  it('merges trial_expired_ack per company instead of replacing the record', async () => {
    const ackedAt = '2026-08-01T10:00:00.000Z'
    enqueue({
      data: {
        ui_state: {
          trial_expired_ack: { '11111111-1111-4111-8111-111111111111': ackedAt },
        },
      },
    })
    enqueue({ data: null })

    const newAck = '2026-08-19T09:00:00.000Z'
    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { trial_expired_ack: Record<string, string> } }
    }>(
      await POST(
        request({
          trial_expired_ack: { '22222222-2222-4222-8222-222222222222': newAck },
        }),
      ),
    )

    expect(status).toBe(200)
    // Acking company B never clears company A's ack.
    expect(body.data.ui_state.trial_expired_ack).toEqual({
      '11111111-1111-4111-8111-111111111111': ackedAt,
      '22222222-2222-4222-8222-222222222222': newAck,
    })
  })

  it('merges setup_skipped per company and replaces that company list whole', async () => {
    enqueue({
      data: {
        ui_state: {
          setup_skipped: {
            '11111111-1111-4111-8111-111111111111': ['claude'],
            '22222222-2222-4222-8222-222222222222': ['receipts'],
          },
        },
      },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { setup_skipped: Record<string, string[]> } }
    }>(
      await POST(
        request({ setup_skipped: { '22222222-2222-4222-8222-222222222222': ['receipts', 'skatteverket'] } }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.setup_skipped).toEqual({
      '11111111-1111-4111-8111-111111111111': ['claude'],
      '22222222-2222-4222-8222-222222222222': ['receipts', 'skatteverket'],
    })
  })

  it('returns 400 when setup_skipped names a step that cannot be skipped', async () => {
    const res = await POST(request({ setup_skipped: { '11111111-1111-4111-8111-111111111111': ['bank'] } }))
    expect(res.status).toBe(400)
  })

  it('returns 400 when a setup_skipped key is not a company UUID', async () => {
    const res = await POST(request({ setup_skipped: { 'not-a-uuid': ['receipts'] } }))
    expect(res.status).toBe(400)
  })

  it('merges first_thing_closed per company', async () => {
    enqueue({
      data: {
        ui_state: { first_thing_closed: { '11111111-1111-4111-8111-111111111111': '2026-11-20T10:00:00.000Z' } },
      },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { first_thing_closed: Record<string, string> } }
    }>(
      await POST(
        request({ first_thing_closed: { '22222222-2222-4222-8222-222222222222': '2026-11-25T09:00:00.000Z' } }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.first_thing_closed).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-11-20T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-11-25T09:00:00.000Z',
    })
  })

  it('returns 400 when first_thing_closed has a key that is not a company UUID', async () => {
    const res = await POST(request({ first_thing_closed: { 'not-a-uuid': '2026-11-25T09:00:00.000Z' } }))
    expect(res.status).toBe(400)
  })

  it('returns 400 when first_thing_closed is not a timestamp', async () => {
    const res = await POST(request({ first_thing_closed: { '11111111-1111-4111-8111-111111111111': 'yes' } }))
    expect(res.status).toBe(400)
  })

  it('merges hem_questions_passed per company', async () => {
    enqueue({
      data: {
        ui_state: { hem_questions_passed: { '11111111-1111-4111-8111-111111111111': '2026-11-20T10:00:00.000Z' } },
      },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { hem_questions_passed: Record<string, string> } }
    }>(
      await POST(
        request({ hem_questions_passed: { '22222222-2222-4222-8222-222222222222': '2026-11-25T09:00:00.000Z' } }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.hem_questions_passed).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-11-20T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-11-25T09:00:00.000Z',
    })
  })

  it('merges agent_questions_not_now per company, and leaves the rest of the bag as it was', async () => {
    enqueue({
      data: {
        ui_state: {
          agent_questions_not_now: { '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z' },
          first_thing_closed: { '11111111-1111-4111-8111-111111111111': '2026-11-20T10:00:00.000Z' },
        },
      },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { agent_questions_not_now: Record<string, string>; first_thing_closed: Record<string, string> } }
    }>(
      await POST(
        request({ agent_questions_not_now: { '22222222-2222-4222-8222-222222222222': '2026-12-04T09:00:00.000Z' } }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.agent_questions_not_now).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-04T09:00:00.000Z',
    })
    expect(body.data.ui_state.first_thing_closed).toEqual({ '11111111-1111-4111-8111-111111111111': '2026-11-20T10:00:00.000Z' })
  })

  it('returns 400 when agent_questions_not_now has a key that is not a company UUID, or a value that is not a timestamp', async () => {
    expect((await POST(request({ agent_questions_not_now: { 'not-a-uuid': '2026-12-04T09:00:00.000Z' } }))).status).toBe(400)
    expect((await POST(request({ agent_questions_not_now: { '11111111-1111-4111-8111-111111111111': true } }))).status).toBe(400)
  })

  it('merges inbox_unsaved_seen per company: seeing one company\'s unsaved mail keeps the mark of another', async () => {
    enqueue({
      data: { ui_state: { inbox_unsaved_seen: { '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z' } } },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: { inbox_unsaved_seen: Record<string, string> } } }>(
      await POST(request({ inbox_unsaved_seen: { '22222222-2222-4222-8222-222222222222': '2026-12-05T14:32:07.123Z' } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.inbox_unsaved_seen).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-05T14:32:07.123Z',
    })
  })

  it('returns 400 when inbox_unsaved_seen has a key that is not a company UUID, or a value that is not a timestamp', async () => {
    expect((await POST(request({ inbox_unsaved_seen: { 'not-a-uuid': '2026-12-05T14:32:07.123Z' } }))).status).toBe(400)
    expect((await POST(request({ inbox_unsaved_seen: { '11111111-1111-4111-8111-111111111111': 'today' } }))).status).toBe(400)
  })

  it('returns 400 when hem_questions_passed has a key that is not a company UUID', async () => {
    const res = await POST(request({ hem_questions_passed: { 'not-a-uuid': '2026-11-25T09:00:00.000Z' } }))
    expect(res.status).toBe(400)
  })

  it('returns 400 when hem_questions_passed is not a timestamp', async () => {
    const res = await POST(request({ hem_questions_passed: { '11111111-1111-4111-8111-111111111111': 'yes' } }))
    expect(res.status).toBe(400)
  })

  it('merges start_page per company, so choosing for one company keeps the others', async () => {
    enqueue({
      data: { ui_state: { start_page: { '11111111-1111-4111-8111-111111111111': 'bookkeeping' } } },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { start_page: Record<string, string> } }
    }>(await POST(request({ start_page: { '22222222-2222-4222-8222-222222222222': 'supplier_invoices' } })))

    expect(status).toBe(200)
    expect(body.data.ui_state.start_page).toEqual({
      '11111111-1111-4111-8111-111111111111': 'bookkeeping',
      '22222222-2222-4222-8222-222222222222': 'supplier_invoices',
    })
  })

  it('returns 400 for a start page that is not one of the choices', async () => {
    for (const page of ['payroll', '/settings', 'https://evil.example/']) {
      const res = await POST(request({ start_page: { '11111111-1111-4111-8111-111111111111': page } }))
      expect(res.status).toBe(400)
    }
  })

  it('returns 400 when a start_page key is not a company UUID', async () => {
    const res = await POST(request({ start_page: { 'not-a-uuid': 'bookkeeping' } }))
    expect(res.status).toBe(400)
  })

  it('merges books_move per company, and a null clears that company only', async () => {
    enqueue({
      data: {
        ui_state: {
          books_move: {
            '11111111-1111-4111-8111-111111111111': { step: 'provider', provider: 'fortnox' },
            '22222222-2222-4222-8222-222222222222': { step: 'sie', provider: null },
          },
        },
      },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { books_move: Record<string, unknown> } }
    }>(
      await POST(
        request({
          books_move: {
            '11111111-1111-4111-8111-111111111111': null,
            '33333333-3333-4333-8333-333333333333': { step: 'sie', provider: 'visma', bank_first: true },
          },
        }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.books_move).toEqual({
      '22222222-2222-4222-8222-222222222222': { step: 'sie', provider: null },
      '33333333-3333-4333-8333-333333333333': { step: 'sie', provider: 'visma', bank_first: true },
    })
  })

  it('returns 400 when books_move names a step or an old system the act does not have', async () => {
    const company = '11111111-1111-4111-8111-111111111111'
    for (const stop of [{ step: 'bank', provider: null }, { step: 'provider', provider: 'excel' }, { step: 'sie' }, { step: 'sie', provider: null, extra: 1 }, { step: 'sie', provider: null, bank_first: false }]) {
      const res = await POST(request({ books_move: { [company]: stop } }))
      expect(res.status).toBe(400)
    }
  })

  it('returns 400 when a books_move key is not a company UUID', async () => {
    const res = await POST(request({ books_move: { 'not-a-uuid': { step: 'sie', provider: null } } }))
    expect(res.status).toBe(400)
  })

  it('returns 500 when the upsert fails', async () => {
    enqueue({ data: null })
    enqueue({ data: null, error: { message: 'boom' } })

    const res = await POST(request({ create_mode: { bookkeeping: 'mall' } }))
    expect(res.status).toBe(500)
  })

  it('accepts the retired shell and nav keys from old clients without storing them', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: Record<string, unknown> }
    }>(
      await POST(
        request({
          shell: 'v1',
          nav_collapsed: true,
          nav_folds: { register: true },
          create_mode: { bookkeeping: 'mall' },
        }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({
      tx_columns: { hidden: ['date'] },
      create_mode: { bookkeeping: 'mall' },
    })
  })

  it('returns 200 for a lone retired key and leaves the bag as it was', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: Record<string, unknown> }
    }>(await POST(request({ shell: 'v2' })))

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({ tx_columns: { hidden: ['date'] } })
  })

  it('returns 400 on an unknown shell value', async () => {
    const res = await POST(request({ shell: 'v3' }))
    expect(res.status).toBe(400)
  })

  it('stores the Transaktioner column list whole', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: { tx_columns: { hidden: string[] } } } }>(
      await POST(request({ tx_columns: { hidden: ['account'] } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.tx_columns).toEqual({ hidden: ['account'] })
  })

  it('returns 400 on unknown tx_columns keys', async () => {
    const res = await POST(request({ tx_columns: { order: ['date'] } }))
    expect(res.status).toBe(400)
  })

  it('stores the Leverantörsfakturor column list whole, beside the Transaktioner one', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] }, si_columns: { shown: ['ocr', 'vat'] } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ si_columns: { shown: ['invoice_date'] } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({ tx_columns: { hidden: ['date'] }, si_columns: { shown: ['invoice_date'] } })
  })

  it('returns 400 on unknown si_columns keys', async () => {
    const res = await POST(request({ si_columns: { hidden: ['ocr'] } }))
    expect(res.status).toBe(400)
  })

  it('stores the Discord invite dismissal beside the existing keys', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] } } } })
    enqueue({ data: null })
    const dismissedAt = '2026-11-10T12:00:00.000Z'

    const { status, body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ discord_invite_dismissed_at: dismissedAt })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({
      tx_columns: { hidden: ['date'] },
      discord_invite_dismissed_at: dismissedAt,
    })
  })

  it('stores the hidden support button beside the existing keys, and shows it again', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] } } } })
    enqueue({ data: null })
    const hidden = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ support_fab_hidden: true })),
    )
    expect(hidden.status).toBe(200)
    expect(hidden.body.data.ui_state).toEqual({ tx_columns: { hidden: ['date'] }, support_fab_hidden: true })

    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] }, support_fab_hidden: true } } })
    enqueue({ data: null })
    const shown = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ support_fab_hidden: false })),
    )
    expect(shown.body.data.ui_state).toEqual({ tx_columns: { hidden: ['date'] }, support_fab_hidden: false })
  })

  it('stores the verifikat list row density beside the existing keys, and switches it back', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] } } } })
    enqueue({ data: null })
    const compact = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ journal_density: 'compact' })),
    )
    expect(compact.status).toBe(200)
    expect(compact.body.data.ui_state).toEqual({ tx_columns: { hidden: ['date'] }, journal_density: 'compact' })

    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] }, journal_density: 'compact' } } })
    enqueue({ data: null })
    const comfortable = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ journal_density: 'comfortable' })),
    )
    expect(comfortable.body.data.ui_state).toEqual({ tx_columns: { hidden: ['date'] }, journal_density: 'comfortable' })
  })

  it('returns 400 on an unknown journal_density value', async () => {
    const res = await POST(request({ journal_density: 'tiny' }))
    expect(res.status).toBe(400)
  })

  it('keeps the Inkorg booking fold open or closed beside the existing keys', async () => {
    enqueue({ data: { ui_state: { journal_density: 'compact' } } })
    enqueue({ data: null })
    const open = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ inkorg_booking_open: true })),
    )
    expect(open.status).toBe(200)
    expect(open.body.data.ui_state).toEqual({ journal_density: 'compact', inkorg_booking_open: true })

    enqueue({ data: { ui_state: { journal_density: 'compact', inkorg_booking_open: true } } })
    enqueue({ data: null })
    const closed = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ inkorg_booking_open: false })),
    )
    expect(closed.body.data.ui_state).toEqual({ journal_density: 'compact', inkorg_booking_open: false })
  })

  it('returns 400 when inkorg_booking_open is not a boolean', async () => {
    const res = await POST(request({ inkorg_booking_open: 'open' }))
    expect(res.status).toBe(400)
  })

  it('stores the client list order beside the existing keys, and changes it', async () => {
    enqueue({ data: { ui_state: { journal_density: 'compact' } } })
    enqueue({ data: null })
    const byNumber = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ client_sort: 'client_number' })),
    )
    expect(byNumber.status).toBe(200)
    expect(byNumber.body.data.ui_state).toEqual({ journal_density: 'compact', client_sort: 'client_number' })

    enqueue({ data: { ui_state: { journal_density: 'compact', client_sort: 'client_number' } } })
    enqueue({ data: null })
    const urgent = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ client_sort: 'urgent' })),
    )
    expect(urgent.body.data.ui_state).toEqual({ journal_density: 'compact', client_sort: 'urgent' })
  })

  it('returns 400 on an unknown client_sort value', async () => {
    const res = await POST(request({ client_sort: 'deadline' }))
    expect(res.status).toBe(400)
  })

  it('returns 400 when support_fab_hidden is not a boolean', async () => {
    const res = await POST(request({ support_fab_hidden: 'yes' }))
    expect(res.status).toBe(400)
  })

  it('returns 400 when discord_invite_dismissed_at is not an ISO timestamp', async () => {
    const res = await POST(request({ discord_invite_dismissed_at: 'yes' }))
    expect(res.status).toBe(400)
  })

  it('stores the hidden area sidebar beside the existing keys, and shows it again', async () => {
    enqueue({ data: { ui_state: { nav_favorites: ['/accounts'] } } })
    enqueue({ data: null })
    const hidden = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ nav_side_hidden: true })),
    )
    expect(hidden.status).toBe(200)
    expect(hidden.body.data.ui_state).toEqual({ nav_favorites: ['/accounts'], nav_side_hidden: true })

    enqueue({ data: { ui_state: { nav_favorites: ['/accounts'], nav_side_hidden: true } } })
    enqueue({ data: null })
    const shown = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ nav_side_hidden: false })),
    )
    expect(shown.body.data.ui_state).toEqual({ nav_favorites: ['/accounts'], nav_side_hidden: false })
  })

  it('returns 400 when nav_side_hidden is not a boolean', async () => {
    const res = await POST(request({ nav_side_hidden: 'yes' }))
    expect(res.status).toBe(400)
  })

  it('stores the favourite menu rows whole, in the order sent, beside the existing keys', async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] }, nav_favorites: ['/invoices', '/dimensions'] } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ nav_favorites: ['/accounts', '/reports/vat-declaration', '/wiki?view=map'] })),
    )

    expect(status).toBe(200)
    // Replaced, never merged: the rows left out of the new list are gone.
    expect(body.data.ui_state).toEqual({
      tx_columns: { hidden: ['date'] },
      nav_favorites: ['/accounts', '/reports/vat-declaration', '/wiki?view=map'],
    })
  })

  it('stores an empty favourites list when the last one is removed', async () => {
    enqueue({ data: { ui_state: { nav_favorites: ['/accounts'] } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ nav_favorites: [] })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({ nav_favorites: [] })
  })

  it('leaves the stored favourites alone when another key is written', async () => {
    enqueue({ data: { ui_state: { nav_favorites: ['/accounts'] } } })
    enqueue({ data: null })

    const { body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ support_fab_hidden: true })),
    )

    expect(body.data.ui_state).toEqual({ nav_favorites: ['/accounts'], support_fab_hidden: true })
  })

  it('stores as many favourites as the cap allows', async () => {
    enqueue({ data: null })
    enqueue({ data: null })
    const full = Array.from({ length: 12 }, (_, index) => `/page-${index}`)

    const res = await POST(request({ nav_favorites: full }))
    expect(res.status).toBe(200)
  })

  it('returns 400 when nav_favorites is not a list', async () => {
    const asString = await POST(request({ nav_favorites: '/accounts' }))
    expect(asString.status).toBe(400)
    const asObject = await POST(request({ nav_favorites: { hrefs: ['/accounts'] } }))
    expect(asObject.status).toBe(400)
  })

  it('returns 400 when nav_favorites holds more than the cap', async () => {
    const tooMany = Array.from({ length: 13 }, (_, index) => `/page-${index}`)
    const res = await POST(request({ nav_favorites: tooMany }))
    expect(res.status).toBe(400)
  })

  it('returns 400 when a nav_favorites entry is not a route path', async () => {
    const relative = await POST(request({ nav_favorites: ['/accounts', 'invoices'] }))
    expect(relative.status).toBe(400)
    const absolute = await POST(request({ nav_favorites: ['https://example.com/accounts'] }))
    expect(absolute.status).toBe(400)
    const notText = await POST(request({ nav_favorites: [42] }))
    expect(notText.status).toBe(400)
  })

  it('returns 400 when a nav_favorites entry is longer than a route path gets', async () => {
    const res = await POST(request({ nav_favorites: [`/${'a'.repeat(200)}`] }))
    expect(res.status).toBe(400)
  })

  it('stores the underlag width beside the existing keys, and replaces it on the next drag', async () => {
    enqueue({ data: { ui_state: { journal_density: 'compact' } } })
    enqueue({ data: null })
    const first = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ document_split: 0.55 })),
    )
    expect(first.status).toBe(200)
    expect(first.body.data.ui_state).toEqual({ journal_density: 'compact', document_split: 0.55 })

    enqueue({ data: { ui_state: { journal_density: 'compact', document_split: 0.55 } } })
    enqueue({ data: null })
    const second = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ document_split: 0.4 })),
    )
    expect(second.body.data.ui_state).toEqual({ journal_density: 'compact', document_split: 0.4 })
  })

  it('goes back to the automatic layout when the underlag width is cleared', async () => {
    enqueue({ data: { ui_state: { journal_density: 'compact', document_split: 0.55 } } })
    enqueue({ data: null })
    const res = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ document_split: null })),
    )
    expect(res.status).toBe(200)
    expect(res.body.data.ui_state).toEqual({ journal_density: 'compact', document_split: null })
  })

  it('returns 400 when the underlag width is outside 30 to 70 percent', async () => {
    expect((await POST(request({ document_split: 0.2 }))).status).toBe(400)
    expect((await POST(request({ document_split: 0.8 }))).status).toBe(400)
  })

  it('returns 400 when the underlag width is not a number', async () => {
    const res = await POST(request({ document_split: '0.5' }))
    expect(res.status).toBe(400)
  })
})
