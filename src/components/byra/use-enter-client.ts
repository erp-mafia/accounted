'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { companySwitchErrorKey, performCompanySwitch } from '@/lib/company/switch-client'

/**
 * Entering a client from one of the byrå's lists: switches the company and
 * opens `destination` there, or without one the person's start page
 * (lib/company/start-page.ts). `pendingId` is the client being entered, and
 * one entry runs at a time. A switch that fails says why in the company
 * switcher's own sentences.
 */
export function useEnterClient(): { pendingId: string | null; enter: (companyId: string, destination?: string) => Promise<void> } {
  const tSwitcher = useTranslations('company_switcher')
  const { toast } = useToast()
  const [pendingId, setPendingId] = useState<string | null>(null)

  const enter = async (companyId: string, destination?: string) => {
    if (pendingId) return
    setPendingId(companyId)
    const result = await performCompanySwitch(companyId, { destination })
    if (result?.error) {
      setPendingId(null)
      toast({ title: tSwitcher(companySwitchErrorKey(result.error)), variant: 'destructive' })
    }
  }
  return { pendingId, enter }
}
