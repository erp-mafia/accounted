/**
 * A staged proposal's title: written once, in Swedish, where it is staged,
 * and read in the approver's language.
 *
 * Every staging path builds its title with the stagedTitle tag:
 *
 *   title: stagedTitle('create_customer')`Ny kund: ${name}`
 *
 * The tag returns the Swedish text exactly as the template literal would
 * (pending_operations.title: what agents, the API and the audit read) and,
 * beside it, the message (pending_operations.title_i18n): the key under
 * pending.titles and the values in order. The approval queue renders the
 * message in the viewer's catalogue (useProposalTitle); a row staged before
 * the message existed, or one whose key a catalogue lacks, shows its stored
 * title.
 *
 * In src/messages/sv.json the key holds the template literal's own text with
 * {0}, {1}, ... where its values go, and en.json says the same in English:
 * __tests__/staged-title-catalog.test.ts holds both to the code. A value that
 * is itself words (a fallback like "okänd", a clause said only sometimes) is
 * a nested stagedTitle, so it is translated too; a name that has its own
 * English beside it in the code (a package's) is a localizedValue.
 */

/** A name with its own translation: the Swedish in the title text, both in the message. */
export interface StagedTitleLocalized {
  sv: string
  en: string
}

/** One value of a title: data as it was written, a nested title, or a name in both languages. */
export type StagedTitleValue = string | StagedTitleMessage | StagedTitleLocalized

/** pending_operations.title_i18n: the key under pending.titles and its values, {0} first. */
export interface StagedTitleMessage {
  key: string
  values?: StagedTitleValue[]
}

/**
 * The Swedish text and its message. Used as a string (a template literal, a
 * log line, JSON), it is the Swedish text, so a place that only wants the
 * text reads it as before.
 */
export class StagedTitle {
  constructor(
    readonly text: string,
    readonly message: StagedTitleMessage | null,
  ) {}

  toString(): string {
    return this.text
  }

  toJSON(): string {
    return this.text
  }
}

/** A name in Swedish and English, for a title value (localizedValue). */
export class LocalizedTitleValue {
  constructor(
    readonly sv: string,
    readonly en: string,
  ) {}

  toString(): string {
    return this.sv
  }
}

/** A title value that names something with its own English beside it in the code. */
export function localizedValue(sv: string, en: string): LocalizedTitleValue {
  return new LocalizedTitleValue(sv, en)
}

/**
 * The title of a proposal under `key` (pending.titles.<key>), as a tag:
 * stagedTitle('key')`Swedish text ${value}`. A value is written as the
 * template literal would write it; a StagedTitle value is nested, and a
 * localizedValue is written in Swedish and kept in both languages.
 */
export function stagedTitle(key: string) {
  return (strings: TemplateStringsArray, ...values: unknown[]): StagedTitle => {
    let text = strings[0]
    const messageValues: StagedTitleValue[] = []
    values.forEach((value, index) => {
      if (value instanceof StagedTitle) {
        text += value.text
        messageValues.push(value.message ?? value.text)
      } else if (value instanceof LocalizedTitleValue) {
        text += value.sv
        messageValues.push({ sv: value.sv, en: value.en })
      } else {
        const written = `${value}`
        text += written
        messageValues.push(written)
      }
      text += strings[index + 1]
    })
    return new StagedTitle(text, messageValues.length > 0 ? { key, values: messageValues } : { key })
  }
}

/**
 * A title whose stored text a step changes (trimmed, cut to a length): the
 * message stays as it is, and the queue's rendering trims and collapses
 * whitespace the same way.
 */
export function mapTitleText(title: StagedTitle, change: (text: string) => string): StagedTitle {
  return new StagedTitle(change(title.text), title.message)
}

/**
 * A title whose last value is cut so its Swedish text stays within `max`
 * characters, the text `.slice(0, max)` gave, while the message carries the
 * same cut value: the queue's rendering is bounded in every language.
 * `build` must end the title with the value.
 */
export function titleWithin(max: number, value: string, build: (value: string) => StagedTitle): StagedTitle {
  const full = build(value)
  const over = full.text.length - max
  return over > 0 ? build(value.slice(0, Math.max(0, value.length - over))) : full
}

/**
 * Title values joined with ", " into one value, each part translated on its
 * own: the text is parts.join(', '). Empty for no parts.
 */
export function joinTitleValues(parts: ReadonlyArray<StagedTitle | string>): StagedTitle | string {
  if (parts.length === 0) return ''
  const [first, ...rest] = parts
  return rest.length === 0 ? first : stagedTitle('list_pair')`${first}, ${joinTitleValues(rest)}`
}

const KEY_RE = /^[a-z0-9_]+$/
const MAX_DEPTH = 8

/** A stored title_i18n, or null when it is not one this code wrote. */
export function readTitleMessage(raw: unknown, depth = 0): StagedTitleMessage | null {
  if (depth > MAX_DEPTH || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { key, values } = raw as { key?: unknown; values?: unknown }
  if (typeof key !== 'string' || !KEY_RE.test(key)) return null
  if (values === undefined) return { key }
  if (!Array.isArray(values)) return null
  const read: StagedTitleValue[] = []
  for (const value of values) {
    if (typeof value === 'string') {
      read.push(value)
      continue
    }
    const localized = readLocalized(value)
    if (localized) {
      read.push(localized)
      continue
    }
    const nested = readTitleMessage(value, depth + 1)
    if (!nested) return null
    read.push(nested)
  }
  return { key, values: read }
}

function readLocalized(raw: unknown): StagedTitleLocalized | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || 'key' in raw) return null
  const { sv, en } = raw as { sv?: unknown; en?: unknown }
  return typeof sv === 'string' && typeof en === 'string' ? { sv, en } : null
}

function isLocalized(value: StagedTitleValue): value is StagedTitleLocalized {
  return typeof value === 'object' && !('key' in value)
}

/** The translator of the pending.titles namespace, as useTranslations('pending.titles') gives it. */
export interface TitleTranslator {
  (key: string, values?: Record<string, string>): string
  has(key: string): boolean
  raw(key: string): unknown
}

const PLACEHOLDER_RE = /\{(\d+)\}/g

function render(message: StagedTitleMessage, t: TitleTranslator, locale: string, depth: number): string | null {
  if (depth > MAX_DEPTH || !t.has(message.key)) return null
  const template = t.raw(message.key)
  if (typeof template !== 'string') return null
  const values: Record<string, string> = {}
  for (const [index, value] of (message.values ?? []).entries()) {
    const text =
      typeof value === 'string'
        ? value
        : isLocalized(value)
          ? (locale === 'sv' ? value.sv : value.en)
          : render(value, t, locale, depth + 1)
    if (text === null) return null
    values[String(index)] = text
  }
  // A template that names a value the row was not staged with (its wording
  // changed since) is not rendered: the stored title is shown instead.
  for (const [, index] of template.matchAll(PLACEHOLDER_RE)) {
    if (!(index in values)) return null
  }
  return t(message.key, values)
}

/**
 * The title in the translator's language (`locale`, the one `t` reads), or
 * null when the row has no message or the catalogue cannot say it: the
 * caller shows the stored title.
 */
export function renderTitleMessage(raw: unknown, t: TitleTranslator, locale: string): string | null {
  const message = readTitleMessage(raw)
  if (!message) return null
  const text = render(message, t, locale, 0)
  return text === null ? null : text.replace(/\s+/g, ' ').trim()
}
