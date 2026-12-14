import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { prefetchGroupTrees, prefetchPerRun } from '@/lib/commitments/tree-prefetch'

export const maxDuration = 300

/**
 * GET /api/commitments/group-map/prefetch/cron, hourly at minute 23
 * (vercel.json, the Docker crontab). Fetches the public ownership trees of a
 * few companies that show a group, before anyone opens their group map
 * (lib/commitments/tree-prefetch.ts): at most GROUP_TREE_PREFETCH_PER_RUN a
 * run, each company once, under the group_tree budget. 0 stops it.
 */
export const GET = withServiceCronContext('cron.group_tree_prefetch', async (_request, ctx) => {
  const result = await prefetchGroupTrees(ctx.supabase, { now: new Date(), perRun: prefetchPerRun() })
  ctx.log.info('group tree prefetch summary', { ...result })
  return NextResponse.json(result)
})
