'use client'

import { useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { mappingTargetsDiffer } from '@/lib/import/account-mapper'
import type { AccountMapping, OpeningBalanceContinuity } from '@/lib/import/types'

interface ComparisonReread {
  /** The review is on screen and the year opens on last year's closing balance. */
  active: boolean
  storagePath: string | null
  filename: string | null
  /** The mapping the comparison on screen was measured through. */
  measuredThrough: AccountMapping[]
  /** The mapping the import is submitted with. */
  mappings: AccountMapping[]
  onRead: (continuity: OpeningBalanceContinuity, measuredThrough: AccountMapping[]) => void
}

/**
 * The preview compares the file's #IB with the books through the mapping the
 * file suggested. An account given another target since then has its amount on
 * another account, so the comparison is read again before the import can
 * start: an answer to the old rows would be about another difference than the
 * one the import finds. `stale` until it is read, `failure` when it could not
 * be ('' without a reason of its own).
 */
export function useComparisonReread({ active, storagePath, filename, measuredThrough, mappings, onRead }: ComparisonReread) {
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const [failure, setFailure] = useState<string | null>(null)
  const stale = active && mappingTargetsDiffer(measuredThrough, mappings)

  useEffect(() => {
    if (!stale || !storagePath || !filename) return
    const controller = new AbortController()
    setFailure(null)
    const form = new FormData()
    form.append('storagePath', storagePath)
    form.append('filename', filename)
    form.append('mappings', JSON.stringify(mappings))
    fetch('/api/import/sie/parse', { method: 'POST', body: form, signal: controller.signal })
      .then(async (res) => {
        const body = await res.json()
        if (controller.signal.aborted) return
        if (!res.ok) throw body
        const continuity = body.preview.openingBalanceContinuity as OpeningBalanceContinuity | undefined
        // The route answers without a comparison when the books could not be read.
        if (continuity) onRead(continuity, mappings)
        else setFailure('')
      })
      .catch((err) => {
        if (!controller.signal.aborted) setFailure(getErrorMessage(err, { locale }))
      })
    return () => controller.abort()
    // onRead is the wizard's own closure over its setters; what is read depends on the file and the mapping only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stale, storagePath, filename, mappings, locale])

  return { stale, failure: stale ? failure : null }
}
