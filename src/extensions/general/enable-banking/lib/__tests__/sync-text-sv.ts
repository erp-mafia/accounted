import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import type { SyncTextFn } from '../sync-text'

/** The helpers' sentences as the Swedish catalogue words them. */
export const svSyncText = createTranslator({ locale: 'sv', messages: sv, namespace: 'bank_sync_text' }) as unknown as SyncTextFn
