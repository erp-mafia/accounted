'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import type { PickerCompany } from '@/components/settings/CompanyPickerList'

/** One row of GET /api/settings/api-keys (the key value is never returned). */
export interface ApiKeyRow {
  id: string
  key_prefix: string
  name: string
  scopes: string[] | null
  rate_limit_rpm: number
  mode?: 'live' | 'test'
  last_used_at: string | null
  revoked_at: string | null
  created_at: string
  client?: string | null
  /** The partner's name for a key minted through a partner (client 'partner:<slug>'); null otherwise. */
  client_label?: string | null
  source?: 'signin' | 'manual'
  /** Per-key company allowlist; null = every company the owner belongs to. */
  company_ids?: string[] | null
  /** Allowlisted companies where the key may only read; null = none. */
  read_only_company_ids?: string[] | null
  /** The largest amount (SEK) the key may post in one entry with no person approving it; null = no limit. */
  unattended_commit_limit?: number | null
  /** The caller's own key: only the owner may change its companies. */
  is_own?: boolean
  can_rotate?: boolean
  /** Whose key a colleague's row is (full name, else e-mail); null for the caller's own. */
  owner_name?: string | null
  /** The service account the key belongs to; null for a person's key. */
  service_account?: { id: string; name: string } | null
}

/**
 * The active company's live API keys, shared by the connections list and the
 * developer section so a key created or revoked in one shows in the other.
 * With `mine` (the byrå cockpit), the caller's own keys in every company
 * instead: the cockpit sits above the clients, and a connection reaches the
 * companies picked when it was made, not the one left open.
 * `companies` is the caller's company list for the company pickers (the
 * route's `meta.companies`); a picker only appears when it holds two or more.
 */
export function useApiKeys({ mine = false }: { mine?: boolean } = {}) {
  const t = useTranslations('settings_api_keys')
  const { toast } = useToast()
  const [keys, setKeys] = useState<ApiKeyRow[]>([])
  const [companies, setCompanies] = useState<PickerCompany[]>([])
  const [isLoading, setIsLoading] = useState(true)
  // The last read failed: what is connected is unknown, so the panel says so
  // instead of showing an empty list (and the connect-Claude hero) to a user
  // who may already be connected.
  const [loadFailed, setLoadFailed] = useState(false)

  const refetch = useCallback(async () => {
    try {
      const res = await fetch(mine ? '/api/settings/api-keys?scope=mine' : '/api/settings/api-keys')
      if (!res.ok) {
        setLoadFailed(true)
        return
      }
      const json = await res.json()
      if (json.data) {
        setKeys(json.data.filter((k: ApiKeyRow) => !k.revoked_at))
      }
      setCompanies(Array.isArray(json.meta?.companies) ? json.meta.companies : [])
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [mine])

  useEffect(() => {
    refetch()
    // Connecting happens in another tab (claude.ai, ChatGPT, a terminal
    // sign-in), so re-read when the user comes back to show the new row.
    const onVisible = () => {
      if (document.visibilityState === 'visible') refetch()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refetch])

  /** Revoke without asking: the caller owns the confirm dialog and its copy. */
  const revoke = useCallback(
    async (id: string, toastTitle: string) => {
      try {
        const res = await fetch(`/api/settings/api-keys/${id}`, { method: 'DELETE' })
        if (!res.ok) throw new Error(String(res.status))
        setKeys((prev) => prev.filter((k) => k.id !== id))
        toast({ title: toastTitle })
      } catch {
        toast({ title: t('toast_revoke_failed'), variant: 'destructive' })
      }
    },
    [toast, t],
  )

  return { keys, companies, isLoading, loadFailed, refetch, revoke }
}
