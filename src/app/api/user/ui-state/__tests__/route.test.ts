/**
 * Tests for POST /api/user/ui-state: the per-user UI preference bag
 * (split-button create modes, assistant panel geometry, column visibility).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

import { POST } from '../route'
import { lookOwner } from '@/lib/theme/look-owner'
import type { AccountLook } from '@/lib/theme/look-record'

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

  it('merges move_receipt_closed per company, and refuses a key or a value that is not one', async () => {
    enqueue({ data: { ui_state: { move_receipt_closed: { '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z' } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: { move_receipt_closed: Record<string, string> } } }>(
      await POST(request({ move_receipt_closed: { '22222222-2222-4222-8222-222222222222': '2026-12-19T09:00:00.000Z' } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.move_receipt_closed).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-19T09:00:00.000Z',
    })
    expect((await POST(request({ move_receipt_closed: { 'not-a-uuid': '2026-12-19T09:00:00.000Z' } }))).status).toBe(400)
    expect((await POST(request({ move_receipt_closed: { '11111111-1111-4111-8111-111111111111': true } }))).status).toBe(400)
  })

  it('merges weekly_run_answered per company, and refuses a key or a value that is not one', async () => {
    enqueue({ data: { ui_state: { weekly_run_answered: { '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z' } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: { weekly_run_answered: Record<string, string> } } }>(
      await POST(request({ weekly_run_answered: { '22222222-2222-4222-8222-222222222222': '2026-12-19T09:00:00.000Z' } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.weekly_run_answered).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-19T09:00:00.000Z',
    })
    expect((await POST(request({ weekly_run_answered: { 'not-a-uuid': '2026-12-19T09:00:00.000Z' } }))).status).toBe(400)
    expect((await POST(request({ weekly_run_answered: { '11111111-1111-4111-8111-111111111111': true } }))).status).toBe(400)
  })

  it('merges weekly_run_choice per company, and refuses a day or a time that does not exist', async () => {
    const [first, second] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    enqueue({ data: { ui_state: { weekly_run_choice: { [first]: { day: 'mon', time: '07:00' } } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: { weekly_run_choice: Record<string, unknown> } } }>(
      await POST(request({ weekly_run_choice: { [second]: { day: 'fri', time: '16:00' } } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.weekly_run_choice).toEqual({ [first]: { day: 'mon', time: '07:00' }, [second]: { day: 'fri', time: '16:00' } })
    for (const refused of [{ day: 'someday', time: '07:00' }, { day: 'mon', time: '25:00' }, { day: 'mon' }, '07:00']) {
      expect((await POST(request({ weekly_run_choice: { [first]: refused } }))).status).toBe(400)
    }
  })

  it('keeps each company its own Hem blocks, replaces one company\'s choice whole, and clears it on null', async () => {
    const [first, second] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    const stored = { [first]: { order: ['bank', 'result'], on: ['bank'] }, [second]: { order: ['vat'], on: ['vat'] } }
    type Body = { data: { ui_state: { hem_blocks: Record<string, unknown> } } }
    enqueue({ data: { ui_state: { hem_blocks: stored } } })
    enqueue({ data: null })
    const changed = await parseJsonResponse<Body>(await POST(request({ hem_blocks: { [first]: { order: ['result', 'bank'], on: [] } } })))
    expect(changed.status).toBe(200)
    expect(changed.body.data.ui_state.hem_blocks).toEqual({ [first]: { order: ['result', 'bank'], on: [] }, [second]: stored[second] })

    enqueue({ data: { ui_state: { hem_blocks: stored } } })
    enqueue({ data: null })
    const cleared = await parseJsonResponse<Body>(await POST(request({ hem_blocks: { [first]: null } })))
    expect(cleared.body.data.ui_state.hem_blocks).toEqual({ [second]: stored[second] })

    for (const refused of [{ order: ['bank'] }, { order: ['made_up'], on: [] }, { order: [], on: [], extra: 1 }]) {
      expect((await POST(request({ hem_blocks: { [first]: refused } }))).status).toBe(400)
    }
  })

  it('changes the stored list of pages on Hem, so a tab with an older list takes nothing back', async () => {
    const [first, second] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    const pages = ['a', 'b', 'c'].map((id) => ({ title: id, url: `https://claude.ai/artifact/${id}` }))
    type Body = { data: { ui_state: { hem_pages: Record<string, unknown> } } }
    // Two pages stored by another tab: this one adds a third without naming them.
    enqueue({ data: { ui_state: { hem_pages: { [first]: pages.slice(0, 2), [second]: [pages[0]] } } } })
    enqueue({ data: null })
    const added = await parseJsonResponse<Body>(await POST(request({ hem_pages: { [first]: { add: pages[2] } } })))
    expect(added.body.data.ui_state.hem_pages).toEqual({ [first]: pages, [second]: [pages[0]] })

    enqueue({ data: { ui_state: { hem_pages: { [first]: pages } } } })
    enqueue({ data: null })
    const removed = await parseJsonResponse<Body>(await POST(request({ hem_pages: { [first]: { remove: pages[1].url } } })))
    expect(removed.body.data.ui_state.hem_pages).toEqual({ [first]: [pages[0], pages[2]] })
  })

  it('links only a page in Claude, in the form Hem opens it, and no more than Hem holds', async () => {
    const [first, second] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    const page = { title: 'Kassan', url: 'https://claude.ai/artifact/FJMSKtcEoBmGrkGQdT35gD' }
    enqueue({ data: { ui_state: { hem_pages: { [first]: [page] } } } })
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ data: { ui_state: { hem_pages: Record<string, unknown> } } }>(
      await POST(request({ hem_pages: { [second]: { add: { ...page, title: '  Kunder ' } } } })),
    )
    expect(status).toBe(200)
    expect(body.data.ui_state.hem_pages).toEqual({ [first]: [page], [second]: [{ ...page, title: 'Kunder' }] })

    for (const refused of [
      { ...page, url: 'https://example.com/artifact/x' },
      { ...page, url: 'javascript:alert(1)' },
      { ...page, url: `${page.url}?q=x` },
      { ...page, title: ' ' },
      { url: page.url },
    ]) {
      expect((await POST(request({ hem_pages: { [first]: { add: refused } } }))).status).toBe(400)
    }
    expect((await POST(request({ hem_pages: { [first]: [page] } }))).status).toBe(400)

    const full = Array.from({ length: 12 }, (_, i) => ({ title: `${i}`, url: `https://claude.ai/artifact/p${i}` }))
    enqueue({ data: { ui_state: { hem_pages: { [first]: full } } } })
    expect((await POST(request({ hem_pages: { [first]: { add: page } } }))).status).toBe(400)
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

  it('merges inkorg_start_answered per company, and refuses a key or a value that is not one', async () => {
    enqueue({ data: { ui_state: { inkorg_start_answered: { '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z' } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: { inkorg_start_answered: Record<string, string> } } }>(
      await POST(request({ inkorg_start_answered: { '22222222-2222-4222-8222-222222222222': '2026-12-20T09:00:00.000Z' } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.inkorg_start_answered).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-20T09:00:00.000Z',
    })
    expect((await POST(request({ inkorg_start_answered: { 'not-a-uuid': '2026-12-20T09:00:00.000Z' } }))).status).toBe(400)
    expect((await POST(request({ inkorg_start_answered: { '11111111-1111-4111-8111-111111111111': true } }))).status).toBe(400)
  })

  it('merges kallor_intro_closed and kallor_hint_closed per company, and refuses a key or a value that is not one', async () => {
    enqueue({
      data: {
        ui_state: {
          kallor_intro_closed: { '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z' },
          kallor_hint_closed: { '11111111-1111-4111-8111-111111111111': '2026-12-02T10:00:00.000Z' },
        },
      },
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{
      data: { ui_state: { kallor_intro_closed: Record<string, string>; kallor_hint_closed: Record<string, string> } }
    }>(
      await POST(
        request({
          kallor_intro_closed: { '22222222-2222-4222-8222-222222222222': '2026-12-20T09:00:00.000Z' },
          kallor_hint_closed: { '22222222-2222-4222-8222-222222222222': '2026-12-20T09:05:00.000Z' },
        }),
      ),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.kallor_intro_closed).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-20T09:00:00.000Z',
    })
    expect(body.data.ui_state.kallor_hint_closed).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-02T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-20T09:05:00.000Z',
    })
    expect((await POST(request({ kallor_intro_closed: { 'not-a-uuid': '2026-12-20T09:00:00.000Z' } }))).status).toBe(400)
    expect((await POST(request({ kallor_intro_closed: { '11111111-1111-4111-8111-111111111111': true } }))).status).toBe(400)
    expect((await POST(request({ kallor_hint_closed: { '11111111-1111-4111-8111-111111111111': 'today' } }))).status).toBe(400)
  })

  it("merges hitta_mail_hint_closed per company, and refuses a key or a value that is not one", async () => {
    enqueue({ data: { ui_state: { hitta_mail_hint_closed: { '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z' } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: { hitta_mail_hint_closed: Record<string, string> } } }>(
      await POST(request({ hitta_mail_hint_closed: { '22222222-2222-4222-8222-222222222222': '2026-12-22T19:00:00.000Z' } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state.hitta_mail_hint_closed).toEqual({
      '11111111-1111-4111-8111-111111111111': '2026-12-01T10:00:00.000Z',
      '22222222-2222-4222-8222-222222222222': '2026-12-22T19:00:00.000Z',
    })
    expect((await POST(request({ hitta_mail_hint_closed: { 'not-a-uuid': '2026-12-22T19:00:00.000Z' } }))).status).toBe(400)
    expect((await POST(request({ hitta_mail_hint_closed: { '11111111-1111-4111-8111-111111111111': 'today' } }))).status).toBe(400)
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

  it('stores the Kundfakturor column list whole, beside the Leverantörsfakturor one', async () => {
    enqueue({ data: { ui_state: { si_columns: { shown: ['ocr'] }, ci_columns: { shown: ['invoice_date'] } } } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ ci_columns: { shown: [] } })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({ si_columns: { shown: ['ocr'] }, ci_columns: { shown: [] } })
  })

  it('returns 400 on unknown ci_columns keys', async () => {
    const res = await POST(request({ ci_columns: { hidden: ['invoice_date'] } }))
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

  it("stores the Inkorg's moved-pages line as closed beside the existing keys, and refuses a value that is no time", async () => {
    enqueue({ data: { ui_state: { tx_columns: { hidden: ['date'] } } } })
    enqueue({ data: null })
    const seenAt = '2026-12-20T17:00:00.000Z'

    const { status, body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ inkorg_moved_seen: seenAt })),
    )

    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({ tx_columns: { hidden: ['date'] }, inkorg_moved_seen: seenAt })

    const refused = await POST(request({ inkorg_moved_seen: 'yes' }))
    expect(refused.status).toBe(400)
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

  describe('the look', () => {
    const malm = { name: 'Studio Malm', main: '#1B6F8A', background: '#FBF4EE', at: 1 }
    const norr = { name: 'Byrå Norr', main: '#7A3E9D', background: '#F4F7FB', at: 2 }
    const mine = { owner: lookOwner('user-1'), id: 'computer:3' }
    const post = async (look: unknown) =>
      parseJsonResponse<{ data: { ui_state: { look: AccountLook; client_sort?: string } } }>(await POST(request({ look })))
    const stored = (look: AccountLook) => {
      enqueue({ data: { ui_state: { client_sort: 'name', look }, updated_at: 't1' } })
      enqueue({ data: null })
    }

    it("merges palettes one by one, so two devices keep each other's, and gets a later rev", async () => {
      stored({ rev: 5, palette: 'forest', palettes: { malm } })
      const { status, body } = await post({ ...mine, palettes: { norr } })
      expect(status).toBe(200)
      expect(body.data.ui_state.look).toMatchObject({ palette: 'forest', palettes: { malm, norr }, seen: { computer: [3, expect.any(Number)] } })
      expect(body.data.ui_state.look.rev).toBeGreaterThan(5)
      expect(body.data.ui_state.client_sort).toBe('name')
    })

    it('has a later rev also when the clock is behind the last save', async () => {
      const ahead = Date.now() + 60_000
      stored({ rev: ahead, palette: 'forest' })
      expect((await post({ ...mine, palette: 'sand' })).body.data.ui_state.look.rev).toBe(ahead + 1)
    })

    it('removes a palette sent as null', async () => {
      stored({ rev: 5, palette: 'custom:malm', palettes: { malm, norr } })
      const { body } = await post({ ...mine, palette: 'neutral', palettes: { malm: null } })
      expect(body.data.ui_state.look).toMatchObject({ palette: 'neutral' })
      expect(Object.keys(body.data.ui_state.look.palettes!)).toEqual(['norr'])
    })

    it('makes a change that comes again only once', async () => {
      const look: AccountLook = { rev: 5, palette: 'sand', palettes: {}, seen: { computer: [3, 4], thephone: [9, 5] } }
      stored(look)
      expect((await post({ ...mine, palettes: { malm } })).body.data.ui_state.look).toEqual(look)
      // The next one from the same browser is new.
      stored(look)
      expect((await post({ ...mine, id: 'computer:4', palettes: { malm } })).body.data.ui_state.look.palettes).toEqual({ malm })
    })

    it("takes a browser's choice from before the look was saved here only when there is none", async () => {
      stored({ rev: 5, palettes: {} })
      expect((await post({ ...mine, first: true, palette: 'sand' })).body.data.ui_state.look.palette).toBe('sand')
      stored({ rev: 5, palette: 'forest' })
      expect((await post({ ...mine, first: true, palette: 'sand' })).body.data.ui_state.look.palette).toBe('forest')
    })

    it('returns 400, and writes nothing, for more palettes than an account holds', async () => {
      stored({ rev: 5, palettes: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`p${i}`, malm])) })
      expect((await POST(request({ look: { ...mine, palettes: { norr } } }))).status).toBe(400)
      expect(findCalls('user_preferences', 'update')).toEqual([])
    })

    it('returns 409 for a change made by another person in the same browser', async () => {
      expect((await POST(request({ look: { ...mine, owner: lookOwner('user-2'), palettes: { malm } } }))).status).toBe(409)
      expect(findCalls('user_preferences', 'select')).toEqual([])
    })

    it.each([
      ['no owner', { id: 'computer:3', palette: 'sand' }],
      ['an id without a number', { ...mine, id: 'computer' }],
      ['a palette that does not exist', { ...mine, palette: 'sepia' }],
      ['a choice with a bad id', { ...mine, palette: 'custom:<x>' }],
      ['a colour that is not a colour', { ...mine, palettes: { malm: { ...malm, main: 'url(https://x.example)' } } }],
      ['a name that is too long', { ...mine, palettes: { malm: { ...malm, name: 'x'.repeat(41) } } }],
      ['an unknown key', { ...mine, palettes: { malm: { ...malm, css: 'x' } } }],
      ['a rev from the browser', { ...mine, rev: 9 }],
    ])('returns 400 for %s', async (_what, look) => {
      expect((await POST(request({ look }))).status).toBe(400)
    })
  })

  it('starts over from the newer row when another save landed in between, and loses neither', async () => {
    enqueue({ data: { ui_state: { client_sort: 'name' }, updated_at: 't1' } })
    enqueue({ data: [] })
    enqueue({ data: { ui_state: { client_sort: 'name', support_fab_hidden: true }, updated_at: 't2' } })
    enqueue({ data: [{ user_id: 'user-1' }] })
    const { status, body } = await parseJsonResponse<{ data: { ui_state: Record<string, unknown> } }>(
      await POST(request({ nav_side_hidden: true })),
    )
    expect(status).toBe(200)
    expect(body.data.ui_state).toEqual({ client_sort: 'name', support_fab_hidden: true, nav_side_hidden: true })
    // Each write holds the row to the time it was read.
    expect(findCalls('user_preferences', 'eq').filter(([column]) => column === 'updated_at')).toEqual([['updated_at', 't1'], ['updated_at', 't2']])
  })

  it('returns 500 and writes nothing when the row cannot be read: a write would replace everything in it', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    const res = await POST(request({ nav_side_hidden: true }))
    expect(res.status).toBe(500)
    expect([...findCalls('user_preferences', 'upsert'), ...findCalls('user_preferences', 'update')]).toEqual([])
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
