/**
 * GMAIL_PUSH_ENABLED: `1` or `true` turns mail push on (mail-push.ts). Unset
 * is off, and then nothing reads or writes the push columns of
 * mail_connections (migration 20261217153000), so the code may run before
 * its migration. Its own module so connections.ts can ask it without a cycle
 * through mail-push.ts.
 */
export function gmailPushEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = env.GMAIL_PUSH_ENABLED?.trim().toLowerCase()
  return value === '1' || value === 'true'
}
