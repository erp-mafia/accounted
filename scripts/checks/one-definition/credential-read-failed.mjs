export default {
  rule: 'credential-read-failed',
  says: 'A key, a token or a link that could not be read is told "could not check, try again" (503 with Retry-After, temporarily_unavailable on OAuth), in the same words whatever was presented, and never invalid, used or gone. A fault that stays (isLastingFault) is 500 and names no wait.',
  home: 'src/lib/auth/credential-unread.ts',
  why: 'The key check, the OAuth token endpoint and most public links took a database that did not answer for a missing row, so clients threw away keys that work and people were sent to ask for new links.',
  match: [
    // An OAuth endpoint building the answer, and choosing the wait, itself.
    /\berror:\s*'temporarily_unavailable'/,
  ],
  sanctioned: ['lib/auth/credential-unread.ts'],
}
