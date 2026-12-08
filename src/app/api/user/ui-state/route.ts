import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/require-auth'
import type { UserUiState } from '@/types'
import { SKIPPABLE_SETUP_STEPS } from '@/lib/onboarding/checklist'
import { NAV_FAVORITES_CAP } from '@/lib/navigation/favorites'
import { START_PAGE_IDS } from '@/lib/company/start-page'
import { DOCUMENT_SPLIT_MAX, DOCUMENT_SPLIT_MIN } from '@/lib/documents/viewer/split'
import { BOOKS_MOVE_STEPS } from '@/lib/onboarding-books/move-stop'
import { MIGRATION_PROVIDER_IDS } from '@/lib/providers/catalog'
import { CLIENT_SORTS } from '@/lib/clients/aggregate'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('user/ui-state')

// Partial update: the client sends only the keys it changed. Strict schemas
// so typos fail loudly instead of accumulating junk in the jsonb bag.
const BodySchema = z
  .object({
    // Retired with the Standard layout: the layout picker wrote `shell`, the
    // old sidebar's collapse rail and folds wrote `nav_collapsed` and
    // `nav_folds`. Still accepted in their old shapes so a tab opened before
    // the removal never gets a 400, and dropped before the merge below, so
    // nothing new is stored.
    shell: z.enum(['v1', 'v2']).optional(),
    nav_collapsed: z.boolean().optional(),
    nav_folds: z
      .object({
        register: z.boolean().optional(),
        bokslut: z.boolean().optional(),
      })
      .strict()
      .optional(),
    create_mode: z.record(z.string(), z.string().max(64)).optional(),
    // Assistant panel geometry. Bounds are deliberately looser than the
    // client's viewport clamps: a size saved on a large screen must round-trip
    // even when later read on a small one (the client re-clamps on use).
    agent_panel: z
      .object({
        mode: z.enum(['docked', 'floating']).optional(),
        dock_width: z.number().int().min(320).max(1600).optional(),
        float: z
          .object({
            x: z.number().int().min(-8000).max(16000),
            y: z.number().int().min(-8000).max(16000),
            w: z.number().int().min(280).max(4000),
            h: z.number().int().min(280).max(4000),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    // One-time expired-trial dialog acknowledgement: companyId -> ISO
    // timestamp of the ack. Merged per key like create_mode, so acking one
    // company never clears another's.
    trial_expired_ack: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // Kom igång steps skipped, per company: companyId -> step ids. Merged
    // per key like trial_expired_ack; the list per company is replaced
    // whole (skipping or un-skipping sends that company's full list).
    setup_skipped: z
      .record(z.string().uuid(), z.array(z.enum(SKIPPABLE_SETUP_STEPS)).max(SKIPPABLE_SETUP_STEPS.length))
      .optional(),
    // Where the move of the books waits, per company: companyId -> the
    // books act's step and the old system (lib/onboarding-books/move-stop).
    // Merged per key like trial_expired_ack; null clears that company's.
    books_move: z
      .record(
        z.string().uuid(),
        z
          .object({
            step: z.enum(BOOKS_MOVE_STEPS),
            provider: z.enum(MIGRATION_PROVIDER_IDS).nullable(),
            // The bank was taken first from this step (lib/onboarding-books/move-stop).
            bank_first: z.literal(true).optional(),
          })
          .strict()
          .nullable(),
      )
      .optional(),
    // Hem's first-thing block closed, per company: companyId -> ISO
    // timestamp of the close. Merged per key like trial_expired_ack.
    first_thing_closed: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // Hem's question walk gone through, per company: companyId -> ISO
    // timestamp. Merged per key like first_thing_closed.
    hem_questions_passed: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // Hem's ask whether the agent may ask the company, put off by this
    // person ("Inte nu"), per company: companyId -> ISO timestamp. Merged per
    // key like first_thing_closed. The company's answer is not touched.
    agent_questions_not_now: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // The newest mailed file not saved that this person has seen, per
    // company: companyId -> ISO timestamp of its arrival (lib/inkorg/
    // unsaved-arrivals). Merged per key like first_thing_closed.
    inbox_unsaved_seen: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // One-time Discord invite card: when it was closed or used. Plain
    // top-level value, so the default spread below replaces it.
    discord_invite_dismissed_at: z.string().datetime().optional(),
    // The floating support button hidden or shown again (lib/ui-state/
    // fab-preference.ts). Plain top-level value, replaced by the spread.
    support_fab_hidden: z.boolean().optional(),
    // Transaktioner column visibility. Replaced whole, never merged:
    // the list IS the preference.
    tx_columns: z
      .object({ hidden: z.array(z.string().max(32)).max(16).optional() })
      .strict()
      .optional(),
    // Leverantörsfakturor's extra columns (lib/supplier-invoices/
    // list-columns.ts): the ones this person switched on. Replaced whole,
    // never merged: the list IS the preference.
    si_columns: z
      .object({ shown: z.array(z.string().max(32)).max(16).optional() })
      .strict()
      .optional(),
    // Favoriter (lib/navigation/favorites.ts): the hrefs of the menu rows the
    // person pinned, in the order they were added. Replaced whole, never
    // merged: the list IS the preference. An entry is a route path; the
    // sidebar draws one only when it is a row of the menu, so nothing stored
    // here is ever followed as a link.
    nav_favorites: z.array(z.string().max(200).startsWith('/')).max(NAV_FAVORITES_CAP).optional(),
    // The area sidebar hidden, so the page takes the panel's whole width
    // (components/dashboard/use-nav-side-hidden.ts). Plain top-level value,
    // replaced by the spread. A new key, not the retired nav_collapsed: a bag
    // that still holds that one from the old sidebar must not hide the menu.
    nav_side_hidden: z.boolean().optional(),
    // Verifikat list row density (components/bookkeeping/JournalEntryList).
    // Plain top-level value, replaced by the spread.
    journal_density: z.enum(['compact', 'comfortable']).optional(),
    // The Inkorg's "Så bokförs den" fold kept open or closed (components/
    // inkorg/use-booking-fold-memory.ts). Plain top-level value, replaced by
    // the spread.
    inkorg_booking_open: z.boolean().optional(),
    // Startsida per company (lib/company/start-page.ts): companyId -> the
    // page a sign-in or a company switch lands on. Merged per key like
    // first_thing_closed, so choosing for one company keeps the others.
    start_page: z.record(z.string().uuid(), z.enum(START_PAGE_IDS)).optional(),
    // The underlag's share of the width beside a booking form
    // (lib/documents/viewer/split.ts). Plain top-level value, replaced by
    // the spread; null goes back to the automatic layout.
    document_split: z.number().min(DOCUMENT_SPLIT_MIN).max(DOCUMENT_SPLIT_MAX).nullable().optional(),
    // The client list's order (Klienter, lib/clients/aggregate.ts). Plain
    // top-level value, replaced by the spread.
    client_sort: z.enum(CLIENT_SORTS).optional(),
  })
  .strict()

/** A per-company record without the companies a patch cleared (null). */
function withoutCleared<T>(record: Record<string, T | null>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) as Record<string, T>
}

// User-scoped preference endpoint: no company context exists or is needed,
// so requireAuth() directly (same opt-out as /api/user/locale). RLS scopes
// user_preferences to the caller's own row.
export async function POST(request: Request) {
  const { user, supabase, error } = await requireAuth()
  if (error) return error

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = BodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid ui_state payload' }, { status: 400 })
  }

  // Read-merge-write: last write wins per key. Fine for cosmetic UI state;
  // concurrent tabs converge on the next read.
  const { data: existing } = await supabase
    .from('user_preferences')
    .select('ui_state')
    .eq('user_id', user.id)
    .maybeSingle()

  const current: UserUiState = (existing?.ui_state as UserUiState) ?? {}
  // The retired keys are validated above and never written.
  const { shell: _shell, nav_collapsed: _navCollapsed, nav_folds: _navFolds, ...patch } = parsed.data
  const next: UserUiState = {
    ...current,
    ...patch,
    ...(patch.create_mode
      ? { create_mode: { ...current.create_mode, ...patch.create_mode } }
      : {}),
    ...(patch.agent_panel
      ? { agent_panel: { ...current.agent_panel, ...patch.agent_panel } }
      : {}),
    ...(patch.trial_expired_ack
      ? { trial_expired_ack: { ...current.trial_expired_ack, ...patch.trial_expired_ack } }
      : {}),
    ...(patch.books_move
      ? { books_move: withoutCleared({ ...current.books_move, ...patch.books_move }) }
      : {}),
    ...(patch.first_thing_closed
      ? { first_thing_closed: { ...current.first_thing_closed, ...patch.first_thing_closed } }
      : {}),
    ...(patch.hem_questions_passed
      ? { hem_questions_passed: { ...current.hem_questions_passed, ...patch.hem_questions_passed } }
      : {}),
    ...(patch.agent_questions_not_now
      ? { agent_questions_not_now: { ...current.agent_questions_not_now, ...patch.agent_questions_not_now } }
      : {}),
    ...(patch.inbox_unsaved_seen
      ? { inbox_unsaved_seen: { ...current.inbox_unsaved_seen, ...patch.inbox_unsaved_seen } }
      : {}),
    ...(patch.setup_skipped
      ? { setup_skipped: { ...current.setup_skipped, ...patch.setup_skipped } }
      : {}),
    ...(patch.start_page
      ? { start_page: { ...current.start_page, ...patch.start_page } }
      : {}),
  }

  const { error: upsertError } = await supabase
    .from('user_preferences')
    .upsert({ user_id: user.id, ui_state: next }, { onConflict: 'user_id' })

  if (upsertError) {
    log.error('ui state save failed', toError(upsertError))
    return NextResponse.json({ error: 'Could not save UI preferences' }, { status: 500 })
  }

  return NextResponse.json({ data: { ui_state: next } })
}
