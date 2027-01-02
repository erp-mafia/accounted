import { isAttesterRole } from './attester-role'

/**
 * Whether a member with this role may write in the company: every role but
 * the read-only one and the attest-only one, whose approvals are not writes
 * of its own. No role (no active company, not a member) may not.
 * What a page shows follows this; the API (requireWritePermission) and the
 * database (current_user_can_write) remain what enforces it.
 */
export function roleMayWrite(role: string | null | undefined): boolean {
  return role != null && role !== 'viewer' && !isAttesterRole(role)
}
