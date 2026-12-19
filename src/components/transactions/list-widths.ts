/**
 * What a bank row shows by the width of its LIST. Obokförda and Alla each sit
 * in an @container, and these classes ask it, never the screen (sm:, md:):
 * the menus take 356px of the window and 456px from 1440px up, so a 1024px
 * tablet leaves the list 626px. Columns that asked the screen made the table
 * up to 329px wider than its box there, with the amount and the row's button
 * out of sight and every description cut to a few letters.
 */

/**
 * From which width an optional column of Obokförda shows. Konto goes first
 * and Datum last, whose date moves under the description. A bank row's drawer
 * shows all three; a skattekonto row has none, and its account is always the
 * skattekonto.
 */
export const COLUMN_SHOWN_CLASS = {
  date: 'hidden @xl:table-cell',
  category: 'hidden @3xl:table-cell',
  account: 'hidden @[54rem]:table-cell',
} as const

/**
 * From which width the column chooser shows: with Konto, so it lists only
 * columns that can appear. A person who has hidden one finds the way back from
 * where the first of them can.
 */
export const COLUMN_CHOOSER_CLASS = { allShown: '@[54rem]:inline-flex', someHidden: '@xl:inline-flex' } as const

/**
 * The account in the Konto column (AccountName): a long one ("Länsförsäkringar
 * Bank ••1234") took its width from the description.
 */
export const ACCOUNT_NAME_CLASS = 'flex max-w-[min(16rem,15cqw)] gap-1'

/**
 * A row's button says a short word ("Granska", "Matcha") until its whole label
 * fits. A label about as long as "Granska och bokför" shows with it; the long
 * ones (a supplier invoice, ROT/RUT, a person's utlägg) pushed the table out of
 * its box even on a 1440px screen, so they wait for a wide list.
 */
export const BUTTON_LABEL_CLASS = {
  normal: { short: '@2xl:hidden', whole: 'hidden max-w-[10rem] truncate @2xl:inline' },
  long: { short: '@6xl:hidden', whole: 'hidden max-w-[16rem] truncate @6xl:inline' },
} as const

/** The line under the description while the list has no Datum column: the date and what else needs saying. */
export const NARROW_LINE_CLASS =
  'row-collapsible [--row-collapsible-max:9rem] flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground @xl:hidden'

/**
 * A note beside the description (whose giro, "redigerad", the category). It
 * gives way before the name does: held at its full length it left the row
 * nameless. It shows from where NARROW_LINE_CLASS ends, so what both can say
 * (a possible duplicate) is always said by one of them.
 */
export const ROW_NOTE_CLASS =
  'hidden min-w-0 shrink-[9999] truncate text-xs text-muted-foreground @xl:block'

/** The same for a badge, which keeps its icon; its text goes in a `truncate` span. */
export const ROW_BADGE_CLASS = 'hidden min-w-7 shrink-[9999] overflow-hidden @xl:inline-flex'
