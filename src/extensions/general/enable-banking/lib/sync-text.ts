/**
 * The catalogue lookup the bank extension's helpers read their sentences
 * through (messages namespace bank_sync_text): useTranslations('bank_sync_text')
 * in a component, createTranslator in a test. A helper decides which sentence
 * fits; the catalogue holds its words in each language.
 */
export type SyncTextFn = (key: string, values?: Record<string, string | number>) => string
