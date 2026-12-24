'use client'

import { useNextStepRows } from '@/components/bookkeeping/use-next-step-rows'
import { decisionCount, placeCounts } from '@/lib/worklist/decision-inbox'
import { usePublishInboxCount } from './need-count'
import { usePublishInboxPlaces } from './inbox-places'

/**
 * The menu's Inkorg row before the Inkorg has been opened in this browser
 * session: the inbox publishes its count and its groups once its list has
 * loaded (need-count.ts, inbox-places.ts), so on the first page of a session
 * the row said nothing and its groups only appeared once it was pressed. This
 * reads the list the inbox reads (useNextStepRows, the same requests and the
 * same cache, so the Inkorg then opens on rows already read) and publishes
 * what the inbox would: the decisions that wait and each group with its
 * count. Mounted by the menu only while no count is known for the company;
 * renders nothing. The inbox, once opened, publishes its own as before.
 */
export function InboxListWarmup({ companyId, questionsEnabled }: { companyId: string; questionsEnabled: boolean }) {
  const read = useNextStepRows({ questionsEnabled })
  const ready = !read.loading && !read.failed
  usePublishInboxCount(companyId, ready ? decisionCount(read.list, read.proposalCount) : null)
  usePublishInboxPlaces(companyId, ready ? { places: placeCounts(read.list, read.proposalCount), shown: null } : null)
  return null
}
