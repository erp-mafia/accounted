import type { DateBucket } from './conversation-display'

/**
 * The agent_chat message key that names a conversation by its intent, on
 * every surface that names one (the /chat/[id] title, the sidebar, the
 * panel and its list). The same intents as INTENT_LABELS in
 * conversation-display.ts; intent-label-keys.test.ts keeps the Swedish
 * catalogue and that map saying the same thing.
 */
// Null-prototype for the same reason as INTENT_LABELS: intent_id comes from
// the database, and 'toString' must not resolve to a function.
export const INTENT_LABEL_KEYS: Readonly<Record<string, string>> = Object.assign(Object.create(null), {
  'transaction.categorization': 'intent_transaction',
  'invoice.draft': 'intent_invoice',
  'supplier_invoice.review': 'intent_supplier_invoice',
  'vat.review': 'intent_vat_review',
  'bokslut.step': 'intent_bokslut',
  'verifikation.draft': 'intent_verifikation',
  'kpi.explain': 'intent_kpi',
  'settings.help': 'intent_settings',
  'inbox.bulk-book': 'intent_inbox_bulk_book',
})

/** The key of an intent's name; general help and an unknown intent get the general one, never the id. */
/** The agent_chat message key of each day group in the conversation lists. */
export const BUCKET_LABEL_KEYS: Readonly<Record<DateBucket, string>> = {
  pinned: 'bucket_pinned',
  today: 'bucket_today',
  yesterday: 'bucket_yesterday',
  thisWeek: 'bucket_this_week',
  older: 'bucket_older',
}

export function intentLabelKey(intentId: string): string {
  return INTENT_LABEL_KEYS[intentId] ?? 'intent_general'
}
