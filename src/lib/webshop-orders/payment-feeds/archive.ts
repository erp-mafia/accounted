import { uploadDocument } from '@/lib/core/documents/document-service'
import { recordDocumentArrival } from '@/lib/intake/arrivals'
import { PAYMENT_FEED_ARCHIVE_PREFIX } from '@/lib/intake/sources'
import type { ArchivePaymentFeedPages } from './sync'

/**
 * The provider's raw pages behind a read of a balance, archived as documents
 * before any row from them is stored (BFL 7 kap), the way the bank syncs
 * archive the bank's answers (lib/bank-feed/sync.ts): each page is a
 * document, each row ingested from it carries the document's id
 * (transactions.raw_document_id), and the page's arrival is recorded.
 *
 * A page read again with the same bytes (the days every run reads again) is
 * the document already archived, not a second copy.
 *
 * A page that cannot be archived never fails the read: its rows are stored
 * without the link, and the failure is logged as an error.
 */
export const archivePaymentFeedPages: ArchivePaymentFeedPages = async (input) => {
  const { admin, companyId, userId, connectionId, provider, accountRef, pages, now, log } = input
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const account = accountRef.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40)
  const ids: Array<string | null> = []
  for (let i = 0; i < pages.length; i++) {
    ids.push(null)
    const json = /^\s*[[{]/.test(pages[i])
    try {
      const buffer = new TextEncoder().encode(pages[i]).buffer as ArrayBuffer
      const archived = await uploadDocument(
        admin,
        userId,
        companyId,
        {
          // The prefix is what names the file as this feed's own archive (lib/intake/sources.ts).
          name: `${PAYMENT_FEED_ARCHIVE_PREFIX}${connectionId}_${account}_${stamp}_p${i + 1}.${json ? 'json' : 'txt'}`,
          buffer,
          ...(json ? { type: 'application/json' } : {}),
        },
        { upload_source: 'api', dedupeByContent: true },
      )
      ids[i] = archived.id
    } catch (err) {
      log.error('raw payment feed page not archived', err instanceof Error ? err : new Error(String(err)), {
        connectionId,
        companyId,
        page: i + 1,
      })
      continue
    }
    try {
      await recordDocumentArrival(admin, {
        companyId,
        source: 'bank_feed',
        documentId: ids[i]!,
        fetchedBy: { type: 'system', user_id: userId, label: 'payment_feed' },
        sourceMeta: { feed: 'payment_feed', provider, connection_id: connectionId, account_ref: accountRef, page: i + 1 },
      })
    } catch (err) {
      // How the page came in is best effort: the page itself is archived.
      log.warn('payment feed page arrival could not be recorded', {
        connectionId,
        companyId,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return ids
}
