'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { ArrowRightIcon, SparklesIcon } from '@/components/icons'
import { signOutAndNavigate } from '@/lib/auth/session-client'
import { Button } from '@/components/ui/button'

/**
 * Stand-in for AgentChat in the sandbox. The real chat surface POSTs to
 * /api/agent/invoke which is server-gated by guardSandbox(), so the input
 * would just produce a 403. Instead of showing that as a raw error, we
 * render a brief description of what the assistant does in production and a
 * single "Skapa konto" CTA. Same chrome (header) as the real chat: only
 * the body swaps out.
 *
 * Mirrors the look of the empty-state but with an explanation block so the
 * sandbox user understands what they're seeing without typing into a
 * dead-end input.
 */
export default function SandboxAgentPreview({
  agentName,
}: {
  agentName: string | null
}) {
  const t = useTranslations('agent_chat')
  const name = agentName?.trim() || t('assistant_name_fallback')

  async function handleCreateAccount() {
    // Sign-out is best-effort: a transient failure shouldn't strand the user
    // on a dead button; navigate to /register either way and let the
    // registration flow re-init auth state.
    await signOutAndNavigate('/register')
  }

  return (
    <div className="flex-1 flex flex-col">
      <div className="flex-1 overflow-y-auto px-5 py-8">
        <div className="mx-auto max-w-md space-y-6">
          <div className="rounded-lg bg-secondary/40 p-5 bg-control shadow-raised">
            <div className="flex items-center gap-2 text-sm font-medium">
              <SparklesIcon className="h-4 w-4" />
              {t('sandbox_preview_title')}
            </div>
            <p className="text-sm text-muted-foreground mt-2 leading-relaxed">
              {t('sandbox_preview_body', { name })}
            </p>
            <p className="text-sm text-muted-foreground mt-3 leading-relaxed">
              {t('sandbox_preview_off')}
            </p>
          </div>

          <ul className="space-y-2 text-sm text-muted-foreground">
            <li className="flex items-start gap-2">
              <span className="text-foreground mt-0.5">·</span>
              <span>
                {t.rich('sandbox_preview_suggests', { em: (chunks) => <span className="text-foreground">{chunks}</span> })}
              </span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-foreground mt-0.5">·</span>
              <span>
                {t.rich('sandbox_preview_explains', { em: (chunks) => <span className="text-foreground">{chunks}</span> })}
              </span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-foreground mt-0.5">·</span>
              <span>
                {t.rich('sandbox_preview_reviews', { em: (chunks) => <span className="text-foreground">{chunks}</span> })}
              </span>
            </li>
          </ul>
        </div>
      </div>

      <div className="border-t-hairline px-5 pt-4 pb-[calc(env(safe-area-inset-bottom,0px)+1rem)]">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            className="flex-1"
            onClick={handleCreateAccount}
          >
            {t('sandbox_create_account', { name })}
            <ArrowRightIcon className="h-4 w-4" />
          </Button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {t.rich('sandbox_preview_data_deleted', {
            link: (chunks) => (
              <Link href="/register" className="underline underline-offset-[3px] hover:text-foreground">
                {chunks}
              </Link>
            ),
          })}
        </p>
      </div>
    </div>
  )
}
