// What a proposal's card leaves out outside the review panel, where the whole of it is a click away.

/** A week: a longer list of days stops there. */
export const COMPACT_DAYS = 7

/** The days as they read there: a week of them, then how many more. */
export const compactDays = (days: string[], detail: boolean, more: (count: number) => string): string[] =>
  detail || days.length <= COMPACT_DAYS ? days : [...days.slice(0, COMPACT_DAYS), more(days.length - COMPACT_DAYS)]

const COMPACT_TEXT = 160

/** A text as it reads there: a long one is cut. */
export const compactText = (text: string) => (text.length > COMPACT_TEXT ? `${text.slice(0, COMPACT_TEXT).trimEnd()}…` : text)
