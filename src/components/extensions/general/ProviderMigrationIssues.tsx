'use client'

import MigrationRecordActions from './MigrationRecordActions'
import type { ProviderMigrationStatus } from '@/lib/providers/migration-contract'
import MigrationDifferenceTable from './MigrationDifferenceTable'
import { useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { formatCurrency, formatDate } from '@/lib/utils'
import {
  migrationIssueHref,
  migrationIssueReason,
  type MigrationIssueReason,
  type ProviderMigrationIssue,
} from '@/lib/providers/migration-contract'
import { PROVIDER_DISPLAY_NAMES } from '@/lib/providers/unfinished-connect'
import type { ProviderName } from '@/lib/providers/types'

/** Records shown per reason before the rest folds behind a "Visa N till" button. */
const VISIBLE_PER_REASON = 8

export function migrationProviderName(provider: string | null | undefined): string {
  return PROVIDER_DISPLAY_NAMES[provider as ProviderName] ?? provider ?? ''
}

interface ReasonGroup {
  key: string
  reason: MigrationIssueReason
  issues: ProviderMigrationIssue[]
}

/** One group per reason, in the order the records were listed. */
function groupByReason(issues: ProviderMigrationIssue[]): ReasonGroup[] {
  const groups = new Map<string, ReasonGroup>()
  for (const issue of issues) {
    const reason = migrationIssueReason(issue)
    const group = groups.get(reason) ?? { key: reason, reason, issues: [] }
    group.issues.push(issue)
    groups.set(reason, group)
  }
  return [...groups.values()]
}

/**
 * The records an import noted, each group with its reason in plain Swedish:
 * the ones that did not come in first, with what to do about them, then the
 * ones that did come in and are only worth a look. Those are never called
 * wrong, and carry no warning colour or glyph. Shared by the review before
 * acceptance and by the result after it, so a finished import keeps listing
 * exactly what it noted.
 */
export default function ProviderMigrationIssues({ issues, provider, missing, noted, truncated, jobId, onUpdated }: {
  jobId?: string
  onUpdated?: (status: ProviderMigrationStatus) => void
  issues: ProviderMigrationIssue[]
  provider: string | null | undefined
  /** Records in the whole job that did not come in, listed or not (migrationNotedCounts). */
  missing: number
  /** Records in the whole job that came in and were noted, listed or not. */
  noted: number
  truncated: boolean
}) {
  const t = useTranslations('extensions')
  const providerName = migrationProviderName(provider)
  if (!issues.length) return null
  return (
    <div className="space-y-6">
      {missing > 0 && <section className="space-y-3">
        <h3 className="text-sm font-medium">{t('ext_arcim_review_section_missing', { count: missing })}</h3>
        {groupByReason(issues.filter(issue => !issue.imported))
          .map(group => <ReasonBlock key={group.key} group={group} provider={providerName} jobId={jobId} onUpdated={onUpdated} />)}
      </section>}
      {noted > 0 && <section className="space-y-3">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{t('ext_arcim_review_section_noted', { count: noted })}</h3>
          <p className="text-[13px] text-muted-foreground">{t('ext_arcim_review_section_noted_note', { count: noted })}</p>
        </div>
        {groupByReason(issues.filter(issue => issue.imported))
          .map(group => <ReasonBlock key={group.key} group={group} provider={providerName} jobId={jobId} onUpdated={onUpdated} />)}
      </section>}
      {truncated && <p className="text-[13px] text-muted-foreground">
        {t('ext_arcim_review_truncated', { shown: issues.length, total: missing + noted })}
      </p>}
    </div>
  )
}

function ReasonBlock({ group, provider, jobId, onUpdated }: { group: ReasonGroup; provider: string; jobId?: string; onUpdated?: (status: ProviderMigrationStatus) => void }) {
  const t = useTranslations('extensions')
  const [expanded, setExpanded] = useState(false)
  const shown = expanded ? group.issues : group.issues.slice(0, VISIBLE_PER_REASON)
  const hidden = group.issues.length - shown.length
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <p className="text-sm">{t(`ext_arcim_review_reason_${group.reason}`, { provider, count: group.issues.length })}</p>
        {group.reason === 'noted_amount' && <HelpPopover className="shrink-0">
          {t('ext_arcim_review_reason_noted_amount_help', { provider })}
        </HelpPopover>}
      </div>
      <ul className="divide-y divide-border border-y border-border">
        {shown.map(issue => <IssueLine key={issue.id} issue={issue} jobId={jobId} onUpdated={onUpdated} />)}
      </ul>
      {hidden > 0 && <Button variant="ghost" onClick={() => setExpanded(true)}>
        {t('ext_arcim_review_more', { count: hidden })}
      </Button>}
    </div>
  )
}

function IssueLine({ issue, jobId, onUpdated }: { issue: ProviderMigrationIssue; jobId?: string; onUpdated?: (status: ProviderMigrationStatus) => void }) {
  const t = useTranslations('extensions')
  const label = issue.label
  const kind = t(`ext_arcim_review_record_${issue.resource}`)
  // Only a record whose snapshot was read is known to lack a number: one past
  // the snapshots a read opens is named by its id, without that claim.
  const name = label?.number
    ? `${kind} ${label.number}`
    : `${kind} ${t(label ? 'ext_arcim_review_record_source_id' : 'ext_arcim_review_record_unnamed', { id: issue.source_id })}`
  // A record that reached Accounted opens on its own page, in a new tab so
  // the list stays: that page is where its payment is linked or marked.
  const href = migrationIssueHref(issue)
  const facts = [
    label?.party,
    label?.date ? formatDate(label.date) : null,
    typeof label?.amount === 'number' ? formatCurrency(label.amount, label.currency) : null,
  ].filter(Boolean).join(' · ')
  const voucher = issue.voucher
    ? t('ext_arcim_review_voucher', { voucher: [issue.voucher.series, issue.voucher.number].filter(v => v !== null).join(' ') })
    : null
  const booked = issue.review?.bookedSek
  const expected = issue.review?.expectedSek
  const amounts = typeof booked === 'number' && typeof expected === 'number'
    // On a customer invoice the booked side is what the verifikat leaves on
    // 151x, which can be 0 for a verifikat of the full amount: name the side.
    ? t(issue.resource === 'salesInvoices' ? 'ext_arcim_review_amounts_receivable' : 'ext_arcim_review_amounts',
      { booked: formatCurrency(booked), expected: formatCurrency(expected) })
    : null
  const detail = [voucher, amounts].filter(Boolean).join(': ')
  return (
    <li className="py-2 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        {href
          ? <Link href={href} target="_blank" rel="noopener" title={t('ext_arcim_review_open_record')}
              className="underline decoration-foreground/25 underline-offset-2 hover:decoration-foreground">{name}</Link>
          : <span>{name}</span>}
        {facts && <span className="tabular-nums text-muted-foreground">{facts}</span>}
      </div>
      {detail && <p className="mt-1 text-xs tabular-nums text-muted-foreground">{detail}</p>}
    {issue.error_code === 'MIGRATION_SOURCE_CHANGED' && <MigrationDifferenceTable resource={issue.resource} differences={issue.differences} unavailable={issue.comparisonUnavailable} />}
      {jobId && onUpdated && <MigrationRecordActions jobId={jobId} issue={issue} onUpdated={onUpdated} />}
      </li>
  )
}
