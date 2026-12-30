/**
 * Account search for the manual bookkeeping flow (AccountCombobox).
 *
 * Three problems this solves over a plain `account_name.includes(query)`:
 *
 *  1. Coverage: the combobox is fed two sources: the company's *active* chart
 *     and (optionally) the full BAS 2026 catalog. A user who types "IT" should
 *     find 6540 "IT-tjänster" even if it was never added to their chart yet.
 *     Active accounts always rank first; selecting a catalog-only account is
 *     handled by the existing activate-on-commit rail.
 *
 *  2. Matching: names are terse and statutory, so the everyday word the user
 *     reaches for is often in the description, mid-name, or typed without
 *     diacritics. We fold diacritics (so "lon" matches "Lön"), search
 *     number + name + description, and require every token to match (so word
 *     order and the hyphen in "IT-tjänster" stop mattering).
 *
 *  3. What was bought: "friskvård" is in no BAS name or description. The
 *     words the catalogue rows carry (bas-data/account-search-words.ts) find
 *     the accounts such a purchase is booked on, each saying the word it was
 *     found by. They only suggest: they come after the company's own accounts
 *     that say the word themselves.
 *
 * Build the index once per (active, catalog) pair with buildAccountIndex, then
 * call searchAccounts per keystroke: the per-keystroke work is just substring
 * checks over pre-folded haystacks.
 */

/** A word for something that is booked on an account. */
export interface AccountSearchWord {
  word: string
  /** The account's place among those the word is booked on: 0 is the usual one. */
  place: number
}

/** Minimal shape both an active BASAccount and a catalog row satisfy. */
export interface SearchableAccount {
  account_number: string
  account_name: string
  account_class: number
  description?: string | null
  /** On a catalogue row: what is bought and booked on the account, in everyday words. */
  search_words?: readonly AccountSearchWord[]
}

/**
 * A chart row as served by /api/bookkeeping/accounts: a SearchableAccount
 * that may also carry the chart's is_active flag.
 */
export interface ChartAccountLike extends SearchableAccount {
  is_active?: boolean | null
}

/** A single result row the combobox renders. */
export interface AccountSearchItem {
  account_number: string
  account_name: string
  account_class: number
  /** true = already in the company's chart; false = catalog-only (activates on commit). */
  isActive: boolean
  /** Set on a suggestion: the everyday word for what was bought that found the account. */
  matchedWord?: string
}

export interface AccountIndexEntry {
  item: AccountSearchItem
  /** Folded "number name description": the text every token is matched against. */
  haystack: string
  /** Folded name only: used for "starts with" / name-hit ranking. */
  nameFolded: string
  words: readonly FoldedWord[]
}

/** A word that finds an account by what was bought, folded for the per-keystroke check. */
interface FoldedWord {
  word: string
  /** Folded, with a leading space so a word start reads as ' ' + the token. */
  folded: string
  place: number
}

const DEFAULT_LIMIT = 50

/**
 * Lowercase + strip diacritics so a query typed without Swedish characters
 * still matches: "lon" → "lön", "intakter" → "intäkter", "ranta" → "ränta".
 */
export function foldText(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
}

/**
 * Build the searchable index. Active accounts are added first so that, on a
 * duplicate account number, the active row wins and catalog duplicates are
 * dropped, except the words, which only the catalog has.
 */
export function buildAccountIndex(opts: {
  active: SearchableAccount[]
  catalog?: SearchableAccount[]
}): AccountIndexEntry[] {
  const seen = new Set<string>()
  const words = new Map((opts.catalog ?? []).map((a) => [a.account_number, a.search_words]))
  const entries: AccountIndexEntry[] = []

  const add = (acc: SearchableAccount, isActive: boolean) => {
    if (seen.has(acc.account_number)) return
    seen.add(acc.account_number)
    const description = acc.description ?? ''
    entries.push({
      item: {
        account_number: acc.account_number,
        account_name: acc.account_name,
        account_class: acc.account_class,
        isActive,
      },
      haystack: foldText(`${acc.account_number} ${acc.account_name} ${description}`),
      nameFolded: foldText(acc.account_name),
      words: (words.get(acc.account_number) ?? []).map(({ word, place }) => ({ word, place, folded: ` ${foldText(word)}` })),
    })
  }

  for (const a of opts.active) add(a, true)
  for (const c of opts.catalog ?? []) add(c, false)
  return entries
}

/**
 * Index over the company's ACTIVE chart only. Rows explicitly marked inactive
 * are dropped; rows without the flag count as active (the accounts API already
 * filters server-side, this keeps the index honest if a caller feeds it an
 * unfiltered list). Used by the booking dialog's template picker, where
 * deactivated accounts must not surface as bookable search results.
 */
export function buildActiveAccountIndex(rows: ChartAccountLike[]): AccountIndexEntry[] {
  return buildAccountIndex({ active: rows.filter((r) => r.is_active !== false) })
}

/**
 * Search the index. Returns ranked items (active first), capped at `limit`.
 *
 *  - Empty query → the active chart (what the dropdown shows when first opened).
 *  - All-digit query → prefix match on the account number, spanning the catalog
 *    so "65" browses every 65xx account, not just the active ones.
 *  - Otherwise → token-AND substring match over number + name + description,
 *    then the accounts found by a word for what was bought (wordHit).
 */
export function searchAccounts(
  index: AccountIndexEntry[],
  query: string,
  limit: number = DEFAULT_LIMIT,
): AccountSearchItem[] {
  const trimmed = query.trim()

  if (!trimmed) {
    const out: AccountSearchItem[] = []
    for (const e of index) {
      if (!e.item.isActive) continue
      out.push(e.item)
      if (out.length >= limit) break
    }
    return out
  }

  if (/^\d+$/.test(trimmed)) {
    const hits = index.filter((e) => e.item.account_number.startsWith(trimmed))
    return rank(hits, [trimmed], limit)
  }

  const tokens = foldText(trimmed).split(/[\s-]+/).filter(Boolean)
  if (tokens.length === 0) return []
  const byText = index.filter((e) => tokens.every((t) => e.haystack.includes(t)))
  const byWord = index.flatMap((e) => wordHit(e, tokens) ?? []).sort(
    (a, b) =>
      Number(b.entry.item.isActive) - Number(a.entry.item.isActive) ||
      a.place - b.place ||
      a.entry.item.account_number.localeCompare(b.entry.item.account_number),
  )
  const suggested = (hits: WordHit[]) => hits.map((h) => ({ ...h.entry.item, matchedWord: h.word }))
  const inFull = byWord.filter((h) => h.inFull)
  if (inFull.length === 0) return [...rank(byText, tokens, limit), ...suggested(byWord)].slice(0, limit)

  // The query is a word for what was bought: the company's accounts that say
  // it, then those it is booked on, then the rest ("tåg" is inside "företag").
  const own = new Set(byText.filter((e) => e.item.isActive && startsWords(e.haystack, tokens)))
  const bookedOn = inFull.filter((h) => !own.has(h.entry))
  const listed = new Set([...own, ...bookedOn.map((h) => h.entry)])
  return [
    ...rank([...own], tokens, limit),
    ...suggested(bookedOn),
    ...rank(byText.filter((e) => !listed.has(e)), tokens, limit),
    ...suggested(byWord.filter((h) => !h.inFull)),
  ].slice(0, limit)
}

/** Whether every token starts a word of the folded text. */
function startsWords(text: string, tokens: string[]): boolean {
  const words = text.split(/[^\p{L}\p{N}]+/u)
  return tokens.every((t) => words.some((word) => word.startsWith(t)))
}

/** An account found by a word for what was bought. */
interface WordHit {
  entry: AccountIndexEntry
  word: string
  /** The query is the word, or its first words ("julklapp" of "julklapp till kund"). */
  inFull: boolean
  place: number
}

/**
 * The word that finds the account: one the query spells in full, else, for an
 * account whose own text lacks some of the tokens, one that holds each of
 * those at the start of a word ("gym" finds gymkort, "kort" does not).
 */
function wordHit(entry: AccountIndexEntry, tokens: string[]): WordHit | null {
  const { words } = entry
  if (words.length === 0) return null
  const typed = ` ${tokens.join(' ')} `
  const full = words.find((w) => `${w.folded} `.startsWith(typed))
  if (full) return { entry, word: full.word, inFull: true, place: full.place }
  const missing = tokens.filter((t) => !entry.haystack.includes(t))
  if (missing.length === 0) return null
  const part = words.find((w) => missing.every((t) => w.folded.includes(` ${t}`)))
  return part ? { entry, word: part.word, inFull: false, place: part.place } : null
}

/**
 * Rank: active before catalog → name starts with the first token → all tokens
 * present in the name (vs only reachable via the description) → account number.
 */
function rank(entries: AccountIndexEntry[], tokens: string[], limit: number): AccountSearchItem[] {
  const firstToken = tokens[0] ?? ''
  const scored = entries.map((e) => {
    let score = 0
    if (e.item.isActive) score += 1000
    if (firstToken && e.nameFolded.startsWith(firstToken)) score += 100
    if (tokens.every((t) => e.nameFolded.includes(t))) score += 50
    return { e, score }
  })

  scored.sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : a.e.item.account_number.localeCompare(b.e.item.account_number),
  )

  return scored.slice(0, limit).map((s) => s.e.item)
}
