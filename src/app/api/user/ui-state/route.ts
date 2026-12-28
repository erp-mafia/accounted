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
import { ROUTINE_DAYS } from '@/lib/agent-skills/routine'
import { HEM_BLOCK_IDS } from '@/lib/hem/blocks'
import { HEM_PAGES_MAX, HEM_PAGE_TITLE_MAX, HEM_PAGE_URL_MAX, hemPageUrl, withHemPageChange } from '@/lib/hem/pages'
import { clockTimeSchema } from '@/lib/invariants/zod'
import { lookOwner } from '@/lib/theme/look-owner'
import { lookWith } from '@/lib/theme/look-record'
import { CUSTOM_PALETTE_PREFIX, PALETTE_VALUES } from '@/lib/theme/palettes'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('user/ui-state')

const PALETTE_ID = '[a-z0-9]{1,16}'
const HEX_COLOR = z.string().regex(/^#[0-9A-Fa-f]{6}$/)

/** How often a save starts over when another one landed between its read and its write. */
const SAVE_ATTEMPTS = 5

/** Palettes one account holds at most: every page loads them. The maker stops at 12 (lib/theme/custom-palette.ts). */
const LOOK_PALETTES_MAX = 100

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
    // Hem's receipt of the move closed by this person, per company:
    // companyId -> ISO timestamp of the move it told of
    // (lib/providers/move-receipt.ts). Merged per key like
    // first_thing_closed; a later move shows it again.
    move_receipt_closed: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // Hem's offer of a weekly run answered (scheduled, or "Inte nu"), per
    // company: companyId -> ISO timestamp. Merged per key like
    // first_thing_closed.
    weekly_run_answered: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // The day and time asked for with it, per company. Merged per key like
    // first_thing_closed.
    weekly_run_choice: z
      .record(z.string().uuid(), z.object({ day: z.enum(ROUTINE_DAYS), time: clockTimeSchema }).strict())
      .optional(),
    // Hem's blocks as this person chose them, per company (lib/hem/blocks.ts):
    // the order and the ones shown. Merged per key like first_thing_closed;
    // one company's choice is replaced whole, null goes back to the default.
    hem_blocks: z
      .record(
        z.string().uuid(),
        z
          .object({
            order: z.array(z.enum(HEM_BLOCK_IDS)).max(HEM_BLOCK_IDS.length),
            on: z.array(z.enum(HEM_BLOCK_IDS)).max(HEM_BLOCK_IDS.length),
          })
          .strict()
          .nullable(),
      )
      .optional(),
    // The pages this person's own AI built, linked on Hem, per company
    // (lib/hem/pages.ts). A save sends one page to add or one link to remove,
    // made to the list as it is stored, so a tab with an older list never
    // takes back a page added in another. Only a page in Claude is accepted,
    // in the form it is stored: Hem opens the link.
    hem_pages: z
      .record(
        z.string().uuid(),
        z.union([
          z
            .object({
              add: z
                .object({
                  title: z.string().trim().min(1).max(HEM_PAGE_TITLE_MAX),
                  url: z.string().max(HEM_PAGE_URL_MAX).refine((url) => hemPageUrl(url) === url),
                })
                .strict(),
            })
            .strict(),
          z.object({ remove: z.string().max(HEM_PAGE_URL_MAX) }).strict(),
        ]),
      )
      .optional(),
    // The newest mailed file not saved that this person has seen, per
    // company: companyId -> ISO timestamp of its arrival (lib/inkorg/
    // unsaved-arrivals). Merged per key like first_thing_closed.
    inbox_unsaved_seen: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // The Inkorg's start step answered by this person, per company:
    // companyId -> ISO timestamp (lib/transactions/books-start-rows.ts).
    // Merged per key like first_thing_closed.
    inkorg_start_answered: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // The Inkorg's first-visit card about the sources closed by this person,
    // per company: companyId -> ISO timestamp (lib/kallor/sources.ts).
    // Merged per key like first_thing_closed.
    kallor_intro_closed: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // The suggestion over Källor put off by this person, per company:
    // companyId -> ISO timestamp. Merged per key like first_thing_closed.
    kallor_hint_closed: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // Hitta's line offering to connect the mail, put off by this person, per
    // company: companyId -> ISO timestamp. Merged per key like first_thing_closed.
    hitta_mail_hint_closed: z
      .record(z.string().uuid(), z.string().datetime())
      .optional(),
    // The Inkorg's line about the pages it took in, closed (lib/worklist/
    // inkorg-moved.ts). Plain top-level value, replaced by the spread.
    inkorg_moved_seen: z.string().datetime().optional(),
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
    // Kundfakturor's extra columns, stored the same way: today only
    // 'invoice_date' (app/(dashboard)/invoices/page).
    ci_columns: z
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
    // Ditt utseende (lib/theme/account-look.ts): the chosen palette and the
    // palettes this person made, by id. Merged per palette, so two devices
    // keep each other's; null removes one. `owner` says whose change it is
    // (lib/theme/look-owner.ts), `id` which, so one sent twice is made once.
    look: z
      .object({
        owner: z.string().max(32),
        id: z.string().regex(/^[a-z0-9]{8}:[1-9]\d{0,8}$/),
        first: z.literal(true).optional(),
        palette: z.union([z.enum(PALETTE_VALUES), z.string().regex(new RegExp(`^${CUSTOM_PALETTE_PREFIX}${PALETTE_ID}$`))]).optional(),
        palettes: z
          .record(
            z.string().regex(new RegExp(`^${PALETTE_ID}$`)),
            z
              .object({ name: z.string().min(1).max(40), main: HEX_COLOR, background: HEX_COLOR, at: z.number().int().min(0) })
              .strict()
              .nullable(),
          )
          .refine((palettes) => Object.keys(palettes).length <= LOOK_PALETTES_MAX)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

/** A per-company record without the companies a patch cleared (null). */
function withoutCleared<T>(record: Record<string, T | null>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) as Record<string, T>
}

type UiStatePatch = Omit<z.infer<typeof BodySchema>, 'shell' | 'nav_collapsed' | 'nav_folds'>

function merged(current: UserUiState, { look, hem_pages: pageChanges, ...patch }: UiStatePatch): UserUiState {
  return {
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
    ...(patch.move_receipt_closed
      ? { move_receipt_closed: { ...current.move_receipt_closed, ...patch.move_receipt_closed } }
      : {}),
    ...(patch.weekly_run_answered
      ? { weekly_run_answered: { ...current.weekly_run_answered, ...patch.weekly_run_answered } }
      : {}),
    ...(patch.weekly_run_choice
      ? { weekly_run_choice: { ...current.weekly_run_choice, ...patch.weekly_run_choice } }
      : {}),
    ...(patch.hem_blocks
      ? { hem_blocks: withoutCleared({ ...current.hem_blocks, ...patch.hem_blocks }) }
      : {}),
    ...(pageChanges
      ? {
          hem_pages: {
            ...current.hem_pages,
            ...Object.fromEntries(
              Object.entries(pageChanges).map(([companyId, change]) => [companyId, withHemPageChange(current.hem_pages?.[companyId] ?? [], change)]),
            ),
          },
        }
      : {}),
    ...(patch.inbox_unsaved_seen
      ? { inbox_unsaved_seen: { ...current.inbox_unsaved_seen, ...patch.inbox_unsaved_seen } }
      : {}),
    ...(patch.inkorg_start_answered
      ? { inkorg_start_answered: { ...current.inkorg_start_answered, ...patch.inkorg_start_answered } }
      : {}),
    ...(patch.kallor_intro_closed
      ? { kallor_intro_closed: { ...current.kallor_intro_closed, ...patch.kallor_intro_closed } }
      : {}),
    ...(patch.kallor_hint_closed
      ? { kallor_hint_closed: { ...current.kallor_hint_closed, ...patch.kallor_hint_closed } }
      : {}),
    ...(patch.hitta_mail_hint_closed
      ? { hitta_mail_hint_closed: { ...current.hitta_mail_hint_closed, ...patch.hitta_mail_hint_closed } }
      : {}),
    ...(patch.setup_skipped
      ? { setup_skipped: { ...current.setup_skipped, ...patch.setup_skipped } }
      : {}),
    ...(patch.start_page
      ? { start_page: { ...current.start_page, ...patch.start_page } }
      : {}),
    ...(look ? { look: lookWith(current.look, look, Date.now()) } : {}),
  }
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
    // A body that cannot be read as JSON is the caller's error: answered as a 400.
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = BodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid ui_state payload' }, { status: 400 })
  }

  // The retired keys are validated above and never written.
  const { shell: _shell, nav_collapsed: _navCollapsed, nav_folds: _navFolds, ...patch } = parsed.data

  // A change made by someone else in this browser: before they signed out, or in a tab still open since.
  if (patch.look && patch.look.owner !== lookOwner(user.id)) {
    return NextResponse.json({ error: 'The look belongs to another account' }, { status: 409 })
  }

  // Read-merge-write, last write wins per key. The write goes through only
  // while the row is as it was read (updated_at, set by trigger); else it
  // starts over from the newer row, so saving one key never takes back
  // another, such as a palette someone just made.
  for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
    const { data: existing, error: readError } = await supabase
      .from('user_preferences')
      .select('ui_state, updated_at')
      .eq('user_id', user.id)
      .maybeSingle()
    // Without the row as it is, a write would put this patch in place of everything.
    if (readError) {
      log.error('ui state read failed', toError(readError))
      return NextResponse.json({ error: 'Could not save UI preferences' }, { status: 500 })
    }

    const next = merged((existing?.ui_state as UserUiState) ?? {}, patch)
    if (patch.look && Object.keys(next.look?.palettes ?? {}).length > LOOK_PALETTES_MAX) {
      return NextResponse.json({ error: 'Too many palettes' }, { status: 400 })
    }
    if (Object.entries(patch.hem_pages ?? {}).some(([companyId, change]) => 'add' in change && (next.hem_pages?.[companyId]?.length ?? 0) > HEM_PAGES_MAX)) {
      return NextResponse.json({ error: 'Too many pages' }, { status: 400 })
    }
    const { data: written, error: writeError } = existing
      ? await supabase
          .from('user_preferences')
          .update({ ui_state: next })
          .eq('user_id', user.id)
          .eq('updated_at', existing.updated_at)
          .select('user_id')
      : await supabase
          .from('user_preferences')
          .upsert({ user_id: user.id, ui_state: next }, { onConflict: 'user_id', ignoreDuplicates: true })
          .select('user_id')
    if (writeError) {
      log.error('ui state save failed', toError(writeError))
      return NextResponse.json({ error: 'Could not save UI preferences' }, { status: 500 })
    }
    // Nothing written: another save landed in between.
    if (written?.length !== 0) return NextResponse.json({ data: { ui_state: next } })
  }

  log.error('ui state save lost every attempt to another save')
  return NextResponse.json({ error: 'Could not save UI preferences' }, { status: 500 })
}
