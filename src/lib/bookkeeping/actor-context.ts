/**
 * Transaction-scoped actor context for journal-entry commits: isomorphic half.
 *
 * Carries WHO is relaying a commit (api_key | user | agent_chat | …) from the
 * approval entry points down to commitEntry() without threading a parameter
 * through every pending-operation executor and entry-generator in between.
 * commitEntry() reads it as a fallback and forwards it to the
 * commit_journal_entry RPC, which stamps journal_entries.committed_actor_* and
 * the audit_log COMMIT row (migration 20260619120000).
 *
 * engine.ts is reachable from client component bundles (e.g. the invoice
 * detail page), and client chunks cannot load node:async_hooks: so this
 * module holds only the type + a storage registry, and the AsyncLocalStorage
 * implementation lives in ./actor-context-node (server-only, imported by the
 * approval paths). In a client bundle the registry stays empty and getActor()
 * returns undefined: the same no-attribution default as a server call
 * outside a runWithActor() scope.
 */
import type { ConnectionLimits } from '@/lib/permissions/connection-limits'
import { globalSingleton } from '@/lib/global-singleton'

/** Who staged a proposal, as its pending_operations row names them. */
export interface ProposalStager {
  pending_operation_id: string
  /** The person the agent acted for: not always the one who approved. */
  user_id: string
  actor_type: string
  actor_label: string | null
}

export interface CommitActor {
  /**
   * Matches the journal_entries.committed_actor_type CHECK constraint.
   * 'service_account': a key of a service account (lib/service-accounts),
   * whose label is the account's name; the row's user_id is its sponsor, the
   * person the account acts for.
   */
  type: 'user' | 'api_key' | 'mcp_oauth' | 'cron' | 'system' | 'agent_chat' | 'service_account'
  /** Human-readable credential label, e.g. the API key name. */
  label?: string
  /**
   * The person the credential acts for: the signed-in user, the key's owner,
   * a service account's sponsor, the approver of a pending operation. Absent
   * for a cron run. The database records it as the actor of every write the
   * scope makes through a service-role client (lib/supabase/actor-header.ts),
   * where the transaction has no session to read the person from.
   */
  userId?: string
  /**
   * A scheduled run only: the person who set up what it carries out, whom the
   * issue of its customer invoice may open the next räkenskapsår for
   * (lib/bookkeeping/next-fiscal-year.ts). Not who acts: the run is still
   * recorded as the job. Set by the recurring invoice run and no other job.
   */
  opensFiscalYearFor?: string
  /**
   * SEK ceiling on what this credential may commit WITHOUT human approval,
   * or null/undefined for no limit. Read from api_keys by
   * validate_and_increment_api_key, which is the one place the database itself
   * verifies which credential is acting, so the value is bound to a verified
   * key rather than asserted by the caller.
   *
   * Only ever set for a key credential: `type: 'api_key'`, `'mcp_oauth'`,
   * whose OAuth access token is itself a minted key, or `'service_account'`,
   * a service account's key. Human approvals, cron
   * and the cookie-session routes cannot reach the check that reads it.
   */
  unattendedCommitLimit?: number | null
  /**
   * What the byrå lets this credential do at its clients, by company
   * (lib/permissions/connection-limits.ts). Set for a key credential only, by
   * the same validation as the ceiling above, and read where a staged
   * operation is committed: a connection that may only propose never approves.
   */
  connectionLimits?: ConnectionLimits | null
  /**
   * The person booked without seeing the booking's review: a row's one
   * click, the Inkorg's one click, a bulk booking. Such a commit is never
   * stamped as reviewed, so a booking a booking review rule matches is
   * refused (lib/bookkeeping/booking-review-commit.ts, accounted#130).
   */
  withoutReview?: true
  /**
   * Set while an approval carries out a proposal an agent or a key staged
   * with the word to go past a duplicate warning (allow_duplicate, force):
   * who asked for that. The approver is the actor above; without this the
   * record of the skipped warning would name them as the one who chose it
   * (skipRequestRecord in ./acting-actor.ts).
   */
  skipRequestedBy?: ProposalStager
}

export interface ActorStore {
  getStore(): CommitActor | undefined
}

// Per process, not per module copy (lib/global-singleton.ts): engine.ts may
// run in a copy of this module whose graph never imported ./actor-context-node
// (extension code, which lib/init loads from instrumentation.ts), and must
// still see the storage a route bound.
const binding = globalSingleton('commitActorStore', (): { store: ActorStore | null } => ({ store: null }))

/** Bind the server-side AsyncLocalStorage. Called by ./actor-context-node. */
export function bindActorStore(s: ActorStore): void {
  binding.store = s
}

/** The actor for the current async execution scope, if any. */
export function getActor(): CommitActor | undefined {
  return binding.store?.getStore()
}

/**
 * The commit_method a commit records when its caller names none, read off
 * WHO is committing. Derived at the commit doors, so a new booking path
 * cannot leave HOW blank by forgetting to pass it. cron and system stay NULL:
 * no journal_entries_commit_method_check value describes them, and
 * committed_actor_type already says what they are.
 */
export function defaultCommitMethod(
  actor: CommitActor | undefined
): 'user_accept' | 'api_key' | 'agent' | null {
  switch (actor?.type) {
    case 'user':
      return 'user_accept'
    case 'api_key':
    case 'mcp_oauth':
    case 'service_account':
      return 'api_key'
    case 'agent_chat':
      return 'agent'
    default:
      return null
  }
}
